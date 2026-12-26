/**
 * Jupyter `.ipynb` → `NotebookV1` importer adapter.
 *
 * Closes the bridge "bring your Jupyter notebook into Lingua". The
 * adapter walks nbformat v4 cells, maps each one to a
 * `NotebookCellV1` (`markdown` / `code`), drops unsupported cell
 * kinds (`raw`) and rich outputs with a closed-enum warning code,
 * and enforces caps at the preview boundary so the
 * resulting notebook always passes `parseNotebook` on commit.
 *
 * Design boundaries (per the 2026-05-27 plan):
 *
 *   - Pure parser. Runs entirely in the renderer + shared layer; NO
 *     IPC, NO network, NO sandboxed eval.
 *   - Closed-enum outcome (`ImporterPreviewOutcome<IpynbImporterPreview>`)
 *     with `IPYNB_REJECT_REASONS` carried in the `detail` slot so the
 *     UI can render an ipynb-specific localized hint without widening
 *     the generic `IMPORTER_REJECT_REASONS` taxonomy.
 *   - Output preservation is lossy by design: only the `text/plain`
 *     MIME variant of each output survives as a
 *     `NotebookCellOutputV1`; `image/png`, `text/html`, `application/json`
 *     etc. are dropped with a `'ipynb-rich-output-dropped'` warning.
 *     A later rich-outputs wire-up closes this gap.
 *   - Two-stage size caps: raw `.ipynb` input is capped at 4 MiB
 *     (`MAX_IPYNB_SOURCE_BYTES`) before `JSON.parse` so notebooks with
 *     embedded base64 outputs can be read and stripped; the resulting
 *     `NotebookV1` is then checked against `MAX_NOTEBOOK_BYTES`
 *     (256 KiB) via `serializeNotebook`.
 *   - Language resolution checks `metadata.kernelspec.language`,
 *     `metadata.language_info.name`, and `metadata.kernelspec.name` in
 *     order. When none resolves and code cells lack per-cell Lingua
 *     language metadata, cells default to `'javascript'` with
 *     `'ipynb-unknown-language'` until the user picks a language in
 *     preview. Python cells using `%`/`%%` magics or `!` shell escapes
 *     surface `'ipynb-magic-command'`.
 *
 * The adapter contract (`ImporterAdapter<IpynbImporterPreview,
 * IpynbImporterResult>`) is the same as the cURL adapter — `detect`
 * + `preview` + `import`. Detection (by extension + content
 * sniff) lives in `detect`; the cell-count + language summary
 * chip lives in the preview shape.
 */

import {
  createBlankNotebook,
  isNotebookCodeCell,
  MAX_CELL_SOURCE_LENGTH,
  MAX_CELLS_PER_NOTEBOOK,
  MAX_OUTPUT_TEXT_LENGTH,
  MAX_OUTPUTS_PER_CELL,
  NOTEBOOK_CELL_LANGUAGES,
  serializeNotebook,
  utf8ByteLength,
  type NotebookCellLanguage,
  type NotebookCellOutputV1,
  type NotebookCellV1,
  type NotebookCodeCellV1,
  type NotebookMarkdownCellV1,
  type NotebookV1,
} from '../notebook';
import { MAX_COLLECTION_BYTES } from './collectionTypes';
import type {
  ImporterAdapter,
  ImporterLossyWarning,
  ImporterPreviewOutcome,
  IpynbRejectReason,
  NotebookWarningKind,
} from './types';

/** Max raw `.ipynb` UTF-8 size accepted before stripping embedded outputs. */
export const MAX_IPYNB_SOURCE_BYTES = MAX_COLLECTION_BYTES;

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/**
 * Per-cell preview snippet — small DTO the UI uses to render the
 * "first N cells" band without loading the full notebook into the
 * DOM. Keeps the preview band's rendering cost bounded.
 */
export interface IpynbCellSnippet {
  readonly kind: 'markdown' | 'code';
  readonly language?: NotebookCellLanguage;
  /** Trimmed source preview (first 200 chars). */
  readonly preview: string;
  /** Number of outputs (code cells only). */
  readonly outputCount?: number;
}

/**
 * Preview shape returned by `adapter.preview(source)`. Holds the
 * already-mapped `NotebookV1` so `import(preview)` is a constant-time
 * round-trip. `cellCounts` + `dominantLanguage` drive the
 * summary chip in `<ImportPreviewBody>`.
 */
export interface IpynbImporterPreview {
  /** Discriminator so `<ImportPreviewBody>` branches per importer. */
  readonly kind: 'ipynb-notebook';
  /** The mapped `NotebookV1` ready for `notebookStore.createNotebookForTab`. */
  readonly notebook: NotebookV1;
  /** Snippets of the first up-to-3 cells for the preview band. */
  readonly cellSnippets: ReadonlyArray<IpynbCellSnippet>;
  /** Cell counts (summary chip). */
  readonly cellCounts: {
    readonly total: number;
    readonly code: number;
    readonly markdown: number;
    readonly droppedRaw: number;
  };
  /**
   * Dominant code-cell language. `null` when there are no code cells
   * or the languages tie. The import uses this to auto-flip the
   * FloatingActionPill language chip after confirm.
   */
  readonly dominantLanguage: NotebookCellLanguage | null;
  /** Title derived from `metadata.title` or the filename guess. */
  readonly title: string;
  /** True when metadata could not resolve a language for at least one code cell. */
  readonly needsLanguageSelection: boolean;
  /** Effective notebook-level fallback language currently applied to code cells. */
  readonly selectedLanguage: NotebookCellLanguage;
  /** Closed-enum warning occurrences emitted during the mapping pass. */
  readonly warnings: ReadonlyArray<ImporterLossyWarning>;
}

/**
 * Commit shape — what `import(preview)` returns to the caller.
 * Pure data; the caller (the `useImportPreview` hook) is responsible
 * for writing the notebook into `useNotebookStore` and minting a new
 * tab via `editorStore.addNotebookTab`.
 */
export interface IpynbImporterResult {
  readonly notebook: NotebookV1;
  readonly title: string;
  /**
   * The dominant code-cell language (`null` when none). Caller may
   * use this to auto-flip the FloatingActionPill language chip
   *.
   */
  readonly dominantLanguage: NotebookCellLanguage | null;
}

// ---------------------------------------------------------------------------
// Closed-enum mapping helpers
// ---------------------------------------------------------------------------

const PYTHON_VERSIONED_NAME_RE = /^python\d+(?:\.\d+)*$/;

/**
 * Map a language string (`kernelspec.language` or `language_info.name`)
 * to Lingua's closed `NOTEBOOK_CELL_LANGUAGES`.
 */
function mapKernelLanguage(
  raw: unknown
): NotebookCellLanguage | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (lower.length === 0) return null;
  if ((NOTEBOOK_CELL_LANGUAGES as readonly string[]).includes(lower)) {
    return lower as NotebookCellLanguage;
  }
  if (
    lower === 'js' ||
    lower === 'node' ||
    lower === 'nodejs' ||
    lower === 'ecmascript'
  ) {
    return 'javascript';
  }
  if (lower === 'ts') return 'typescript';
  if (
    lower === 'python2' ||
    lower === 'python3' ||
    lower === 'py' ||
    lower === 'py3' ||
    lower === 'ipython' ||
    PYTHON_VERSIONED_NAME_RE.test(lower)
  ) {
    return 'python';
  }
  return null;
}

/**
 * Map `kernelspec.name` (e.g. `python3`, `lingua-python`, `tslab`, `ipykernel`)
 * to Lingua's closed `NOTEBOOK_CELL_LANGUAGES`.
 */
function mapKernelSpecName(raw: unknown): NotebookCellLanguage | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase().replace(/^lingua-/, '');
  if (lower.length === 0) return null;
  const fromLanguage = mapKernelLanguage(lower);
  if (fromLanguage !== null) return fromLanguage;
  if (lower === 'ipykernel' || lower === 'pyodide') return 'python';
  if (lower === 'ijavascript' || lower === 'javascript-node') return 'javascript';
  if (lower === 'tslab' || lower === 'itypescript' || lower === 'deno') {
    return 'typescript';
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Resolve notebook-level language from metadata in precedence order:
 *   1. `metadata.kernelspec.language`
 *   2. `metadata.language_info.name`
 *   3. `metadata.kernelspec.name`
 */
function resolveNotebookLanguage(
  metadata: Record<string, unknown>
): NotebookCellLanguage | null {
  const kernelspec = asRecord(metadata.kernelspec);
  const fromKernelLang = mapKernelLanguage(kernelspec.language);
  if (fromKernelLang !== null) return fromKernelLang;

  const languageInfo = asRecord(metadata.language_info);
  const fromLangInfo = mapKernelLanguage(languageInfo.name);
  if (fromLangInfo !== null) return fromLangInfo;

  return mapKernelSpecName(kernelspec.name);
}

/**
 * Map a closed-enum `IMPORTER_LOSSY_WARNINGS` ipynb code to the
 * `NOTEBOOK_WARNING_KINDS` telemetry bucket.
 */
export function mapWarningToTelemetryKind(
  code: ImporterLossyWarning
): NotebookWarningKind | null {
  switch (code) {
    case 'ipynb-raw-cell-dropped':
      return 'raw-cell-dropped';
    case 'ipynb-rich-output-dropped':
      return 'rich-output-dropped';
    case 'ipynb-unknown-language':
      return 'unknown-language';
    case 'ipynb-execute-result-stripped':
      return 'execute-result-stripped';
    case 'ipynb-magic-command':
      return 'magic-command';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Output mapping — Jupyter cell output → NotebookCellOutputV1
// ---------------------------------------------------------------------------

interface RawCellOutput {
  output_type?: unknown;
  data?: Record<string, unknown>;
  text?: unknown;
  ename?: unknown;
  evalue?: unknown;
  traceback?: unknown;
}

/**
 * Flatten one Jupyter output to a `NotebookCellOutputV1` text entry,
 * or `null` when nothing salvageable.
 *
 * Supported `output_type` values per nbformat v4:
 *   - `stream` — `text` field is the stdout/stderr payload.
 *   - `execute_result` / `display_data` — `data['text/plain']` is the
 *     fallback text representation; anything else is dropped (warning
 *     `'ipynb-rich-output-dropped'` surfaced separately by the caller).
 *   - `error` — `ename` + `evalue` + `traceback` join into stderr.
 *
 * Returned `kind: 'text'` matches `NotebookCellOutputV1`'s only
 * arm today.
 */
function flattenJupyterOutput(
  raw: RawCellOutput,
  warningSink: ImporterLossyWarning[]
): NotebookCellOutputV1 | null {
  const outputType = typeof raw.output_type === 'string' ? raw.output_type : '';
  if (outputType === 'stream') {
    const text = jupyterTextFieldToString(raw.text);
    if (text.length === 0) return null;
    // Jupyter stream output carries `name: 'stdout' | 'stderr'`; we
    // don't have it on the `RawCellOutput` typing, fall back to stdout.
    const streamName = readStreamName(raw);
    return {
      kind: 'text',
      text: clampOutputText(text),
      stream: streamName,
    };
  }
  if (outputType === 'execute_result' || outputType === 'display_data') {
    const data = raw.data;
    if (data === null || typeof data !== 'object') return null;
    const dataObj = data as Record<string, unknown>;
    // Check for rich-only payload (no text/plain fallback) — surface
    // the lossy-warning even when we return null.
    const hasRich = Object.keys(dataObj).some(
      (mime) => mime !== 'text/plain' && dataObj[mime] !== undefined
    );
    const plain = dataObj['text/plain'];
    if (plain === undefined) {
      if (hasRich) addWarning(warningSink, 'ipynb-rich-output-dropped');
      return null;
    }
    if (hasRich) addWarning(warningSink, 'ipynb-rich-output-dropped');
    const text = jupyterTextFieldToString(plain);
    if (text.length === 0) return null;
    return {
      kind: 'text',
      text: clampOutputText(text),
      stream: 'stdout',
    };
  }
  if (outputType === 'error') {
    const ename = typeof raw.ename === 'string' ? raw.ename : '';
    const evalue = typeof raw.evalue === 'string' ? raw.evalue : '';
    const traceback = Array.isArray(raw.traceback)
      ? raw.traceback
          .filter((entry): entry is string => typeof entry === 'string')
          .join('\n')
      : '';
    const composed = [ename && evalue ? `${ename}: ${evalue}` : ename || evalue, traceback]
      .filter((segment) => segment.length > 0)
      .join('\n');
    if (composed.length === 0) return null;
    return {
      kind: 'text',
      text: clampOutputText(stripAnsi(composed)),
      stream: 'stderr',
    };
  }
  // Unknown output type — drop silently. Jupyter spec keeps the
  // surface small; future additions get a no-op until we wire them.
  return null;
}

function addWarning(
  warningSink: ImporterLossyWarning[],
  warning: ImporterLossyWarning
): void {
  warningSink.push(warning);
}

function readStreamName(raw: RawCellOutput): 'stdout' | 'stderr' {
  const maybeName = (raw as { name?: unknown }).name;
  return typeof maybeName === 'string' && maybeName.toLowerCase() === 'stderr'
    ? 'stderr'
    : 'stdout';
}

function jupyterTextFieldToString(field: unknown): string {
  // nbformat allows both string AND array-of-strings (one entry per line).
  if (typeof field === 'string') return field;
  if (Array.isArray(field)) {
    return field
      .filter((entry): entry is string => typeof entry === 'string')
      .join('');
  }
  return '';
}

function clampOutputText(text: string): string {
  if (text.length <= MAX_OUTPUT_TEXT_LENGTH) return text;
  return `${text.slice(0, MAX_OUTPUT_TEXT_LENGTH - 1)}…`;
}

/**
 * Strip terminal ANSI escape sequences (Jupyter tracebacks include
 * color codes). Conservative regex; covers the SGR sequences that
 * matter for traceback rendering.
 */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\[[\d;]*m/g, '');
}

// ---------------------------------------------------------------------------
// Cell mapping — Jupyter cell → NotebookCellV1
// ---------------------------------------------------------------------------

interface RawJupyterCell {
  cell_type?: unknown;
  source?: unknown;
  outputs?: unknown;
  metadata?: unknown;
  attachments?: unknown;
  execution_count?: unknown;
  id?: unknown;
}

const LINE_MAGIC_OR_SHELL_RE =
  /^[ \t]*(?:%%?[A-Za-z_][A-Za-z0-9_]*\b|!(?!=)\s*\S)/;
const ASSIGN_MAGIC_OR_SHELL_RE =
  /^[ \t]*[A-Za-z_][\w, ]*=\s*(?:!(?!=)\s*\S|%[A-Za-z_][A-Za-z0-9_]*\b)/;

/**
 * Detect IPython/Jupyter line magics (`%`), cell magics (`%%`), shell escapes
 * (`!`), and assignment forms (`files = !ls`, `t = %timeit -o f()`) outside
 * multi-line triple-quoted Python string literals.
 */
function hasUnsupportedJupyterMagic(source: string): boolean {
  let tripleQuote: '"""' | "'''" | null = null;
  const lines = source.split(/\r\n|\r|\n/);

  for (const line of lines) {
    if (
      tripleQuote === null &&
      (LINE_MAGIC_OR_SHELL_RE.test(line) || ASSIGN_MAGIC_OR_SHELL_RE.test(line))
    ) {
      return true;
    }

    let singleQuote: '"' | "'" | null = null;
    for (let i = 0; i < line.length; ) {
      if (tripleQuote !== null) {
        if (line[i] === '\\') {
          i += 2;
        } else if (line.startsWith(tripleQuote, i)) {
          tripleQuote = null;
          i += 3;
        } else {
          i += 1;
        }
        continue;
      }

      if (singleQuote !== null) {
        if (line[i] === '\\') {
          i += 2;
        } else if (line[i] === singleQuote) {
          singleQuote = null;
          i += 1;
        } else {
          i += 1;
        }
        continue;
      }

      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i)) {
        tripleQuote = '"""';
        i += 3;
      } else if (line.startsWith("'''", i)) {
        tripleQuote = "'''";
        i += 3;
      } else if (ch === '"' || ch === "'") {
        singleQuote = ch;
        i += 1;
      } else {
        i += 1;
      }
    }
  }

  return false;
}

function jupyterSourceToString(source: unknown): string {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    return source
      .filter((entry): entry is string => typeof entry === 'string')
      .join('');
  }
  return '';
}

const LINGUA_CELL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function readReusableCellId(rawId: unknown): string | null {
  if (typeof rawId !== 'string') return null;
  return LINGUA_CELL_ID_RE.test(rawId) ? rawId : null;
}

function nextCellId(index: number, usedCellIds: Set<string>): string {
  let candidate: string;
  do {
    candidate = `cell-${index.toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
  } while (usedCellIds.has(candidate));
  return candidate;
}

function resolveCellId(
  rawId: unknown,
  index: number,
  usedCellIds: Set<string>
): string {
  const reusable = readReusableCellId(rawId);
  if (reusable !== null && !usedCellIds.has(reusable)) {
    usedCellIds.add(reusable);
    return reusable;
  }
  const generated = nextCellId(index, usedCellIds);
  usedCellIds.add(generated);
  return generated;
}

interface MapCellOptions {
  index: number;
  notebookLanguage: NotebookCellLanguage;
  warningSink: ImporterLossyWarning[];
  usedCellIds: Set<string>;
}

function mapMarkdownCell(
  raw: RawJupyterCell,
  opts: MapCellOptions
): NotebookMarkdownCellV1 {
  const source = clampCellSource(jupyterSourceToString(raw.source));
  if (
    typeof raw.attachments === 'object' &&
    raw.attachments !== null &&
    !Array.isArray(raw.attachments) &&
    Object.keys(raw.attachments as Record<string, unknown>).length > 0
  ) {
    addWarning(opts.warningSink, 'ipynb-rich-output-dropped');
  }
  return {
    kind: 'markdown',
    id: resolveCellId(raw.id, opts.index, opts.usedCellIds),
    source,
  };
}

/**
 * Read a Lingua-private per-cell language from
 * `metadata.lingua.language` when present (and valid), so a notebook that
 * Lingua exported round-trips its real per-cell JS/TS even though
 * nbformat's single `kernelspec.language` can't express a mix. Standard
 * Jupyter notebooks lack this key and fall back to the kernel language.
 */
function readLinguaCellLanguage(
  metadata: unknown
): NotebookCellLanguage | null {
  if (metadata === null || typeof metadata !== 'object') return null;
  const lingua = (metadata as { lingua?: unknown }).lingua;
  if (lingua === null || typeof lingua !== 'object') return null;
  const language = (lingua as { language?: unknown }).language;
  if (typeof language !== 'string') return null;
  return (NOTEBOOK_CELL_LANGUAGES as readonly string[]).includes(language)
    ? (language as NotebookCellLanguage)
    : null;
}

function mapCodeCell(
  raw: RawJupyterCell,
  opts: MapCellOptions
): NotebookCodeCellV1 {
  const source = clampCellSource(jupyterSourceToString(raw.source));
  const cellLanguage = readLinguaCellLanguage(raw.metadata);
  const effectiveLanguage = cellLanguage ?? opts.notebookLanguage;
  if (effectiveLanguage === 'python' && hasUnsupportedJupyterMagic(source)) {
    addWarning(opts.warningSink, 'ipynb-magic-command');
  }
  const outputs: NotebookCellOutputV1[] = [];
  if (raw.execution_count !== undefined && raw.execution_count !== null) {
    // `execution_count` is cell metadata in nbformat v4. Warn once per
    // executed cell regardless of which output variants are present.
    addWarning(opts.warningSink, 'ipynb-execute-result-stripped');
  }
  if (Array.isArray(raw.outputs)) {
    for (const rawOutput of raw.outputs) {
      if (outputs.length >= MAX_OUTPUTS_PER_CELL) break;
      if (rawOutput === null || typeof rawOutput !== 'object') continue;
      const mapped = flattenJupyterOutput(
        rawOutput as RawCellOutput,
        opts.warningSink
      );
      if (mapped) outputs.push(mapped);
    }
  }
  return {
    kind: 'code',
    id: resolveCellId(raw.id, opts.index, opts.usedCellIds),
    // A Lingua-stamped per-cell language wins over the single
    // kernel language so mixed JS/TS round-trips losslessly.
    language: effectiveLanguage,
    source,
    outputs,
  };
}

function clampCellSource(source: string): string {
  if (source.length <= MAX_CELL_SOURCE_LENGTH) return source;
  return source.slice(0, MAX_CELL_SOURCE_LENGTH);
}

// ---------------------------------------------------------------------------
// Detect — fast probe
// ---------------------------------------------------------------------------

/**
 * Probe: does this look like a Jupyter notebook?
 *
 * Uses a zero-copy scan checking for a leading `{` and a `"nbformat":` key
 * anywhere in the document so multi-megabyte notebooks with large metadata or
 * embedded images still route here without copying megabytes per keystroke.
 */
function detectIpynb(source: string): boolean {
  if (typeof source !== 'string') return false;
  let firstNonWs = 0;
  while (firstNonWs < source.length && source.charCodeAt(firstNonWs) <= 32) {
    firstNonWs += 1;
  }
  if (firstNonWs >= source.length || source.charCodeAt(firstNonWs) !== 123) {
    return false;
  }
  let pos = source.indexOf('"nbformat"', firstNonWs);
  while (pos !== -1) {
    let after = pos + 10;
    while (
      after < source.length &&
      (source.charCodeAt(after) === 32 ||
        source.charCodeAt(after) === 9 ||
        source.charCodeAt(after) === 10 ||
        source.charCodeAt(after) === 13)
    ) {
      after += 1;
    }
    if (after < source.length && source.charCodeAt(after) === 58) {
      return true;
    }
    pos = source.indexOf('"nbformat"', pos + 10);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Preview — parse + map + cap enforcement
// ---------------------------------------------------------------------------

/**
 * `detail` carries an IPYNB_REJECT_REASONS code on rejection. The
 * outer `reason` stays in `IMPORTER_REJECT_REASONS` (closed UI
 * surface). Mapping:
 *
 *   malformed-json       → outer 'malformed'
 *   invalid-shape        → outer 'malformed'
 *   wrong-version        → outer 'unsupported-feature'
 *   source-oversized     → outer 'unsupported-feature'
 *   oversized            → outer 'unsupported-feature'
 *   too-many-cells       → outer 'unsupported-feature'
 */
function rejectWith(
  reason: 'malformed' | 'unsupported-feature',
  detail: IpynbRejectReason
): ImporterPreviewOutcome<IpynbImporterPreview> {
  return { ok: false, reason, detail };
}

export function previewIpynbWithLanguage(
  source: string,
  fallbackLanguage?: NotebookCellLanguage
): ImporterPreviewOutcome<IpynbImporterPreview> {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return { ok: false, reason: 'empty-input' };
  }
  // Raw source cap BEFORE parse so a huge blob can't OOM the renderer.
  if (utf8ByteLength(source) > MAX_IPYNB_SOURCE_BYTES) {
    return rejectWith('unsupported-feature', 'source-oversized');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return rejectWith('malformed', 'malformed-json');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rejectWith('malformed', 'invalid-shape');
  }
  const root = parsed as Record<string, unknown>;

  // nbformat version gate. nbformat v4 (any minor) is the only
  // supported family. v3 / v2 / v1 use a sufficiently different
  // schema that mapping them honestly requires its own slice.
  const nbformat = root.nbformat;
  if (nbformat !== 4) {
    return rejectWith('unsupported-feature', 'wrong-version');
  }
  if (!Array.isArray(root.cells)) {
    return rejectWith('malformed', 'invalid-shape');
  }
  const rawCells = root.cells;
  if (rawCells.length > MAX_CELLS_PER_NOTEBOOK) {
    return rejectWith('unsupported-feature', 'too-many-cells');
  }

  const metadata = asRecord(root.metadata);
  const warningSink: ImporterLossyWarning[] = [];
  const resolvedLanguage = resolveNotebookLanguage(metadata);
  const notebookLanguage: NotebookCellLanguage =
    resolvedLanguage ?? fallbackLanguage ?? 'javascript';

  // Walk cells.
  const cells: NotebookCellV1[] = [];
  let droppedRawCount = 0;
  let usedFallbackLanguage = false;
  const usedCellIds = new Set<string>();
  for (let idx = 0; idx < rawCells.length; idx += 1) {
    const rawCell = rawCells[idx];
    if (
      rawCell === null ||
      typeof rawCell !== 'object' ||
      Array.isArray(rawCell)
    ) {
      return rejectWith('malformed', 'invalid-shape');
    }
    const cell = rawCell as RawJupyterCell;
    const cellType = typeof cell.cell_type === 'string' ? cell.cell_type : '';
    if (cellType === 'markdown') {
      cells.push(
        mapMarkdownCell(cell, {
          index: idx,
          notebookLanguage,
          warningSink,
          usedCellIds,
        })
      );
      continue;
    }
    if (cellType === 'code') {
      if (resolvedLanguage === null && readLinguaCellLanguage(cell.metadata) === null) {
        usedFallbackLanguage = true;
      }
      cells.push(
        mapCodeCell(cell, {
          index: idx,
          notebookLanguage,
          warningSink,
          usedCellIds,
        })
      );
      continue;
    }
    if (cellType === 'raw') {
      droppedRawCount += 1;
      addWarning(warningSink, 'ipynb-raw-cell-dropped');
      continue;
    }
    return rejectWith('malformed', 'invalid-shape');
  }

  if (usedFallbackLanguage && fallbackLanguage === undefined) {
    warningSink.unshift('ipynb-unknown-language');
  }

  // Build a NotebookV1 that always passes `parseNotebook` on commit.
  // Empty notebooks get the blank seed so the user lands on a
  // runnable canvas instead of an empty cells panel.
  const title = deriveNotebookTitle(metadata);
  let notebook: NotebookV1;
  if (cells.length === 0) {
    notebook = createBlankNotebook({
      id: `ipynb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title,
    });
  } else {
    notebook = {
      version: 1,
      id: `ipynb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      createdAt: new Date().toISOString(),
      cells,
    };
  }

  // Enforce the stored NotebookV1 256 KiB cap AFTER stripping rich outputs and
  // attachments so large notebooks whose code/text fits can still import.
  if (serializeNotebook(notebook) === null) {
    return rejectWith('unsupported-feature', 'oversized');
  }

  // When the source mapped to zero usable cells the user still lands
  // on the seeded blank notebook (welcome + demo). Base the summary
  // chip, the snippet band, AND the dominant language on the cells the
  // user ACTUALLY gets so the three never contradict each other. Before
  // this, an empty / all-raw `.ipynb` reported `cellCounts.total: 0`
  // while the snippet band + the committed notebook both showed the 2
  // seeded cells — the preview chip read "0 cells" for a notebook the
  // user opened with 2.
  const surfacedCells = cells.length > 0 ? cells : notebook.cells;
  const cellSnippets = buildCellSnippets(surfacedCells);
  const cellCounts = countCells(surfacedCells, droppedRawCount);
  const dominantLanguage = pickDominantLanguage(surfacedCells);

  const preview: IpynbImporterPreview = {
    kind: 'ipynb-notebook',
    notebook,
    cellSnippets,
    cellCounts,
    dominantLanguage,
    title,
    needsLanguageSelection: usedFallbackLanguage,
    selectedLanguage: notebookLanguage,
    warnings: warningSink,
  };
  return { ok: true, preview, warnings: preview.warnings };
}

function previewIpynb(
  source: string
): ImporterPreviewOutcome<IpynbImporterPreview> {
  return previewIpynbWithLanguage(source);
}

function deriveNotebookTitle(metadata: Record<string, unknown>): string {
  const direct = metadata.title;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim().slice(0, 120);
  }
  // `metadata.kernelspec.display_name` is a reasonable fallback
  // (e.g. "Python 3.11").
  const kernelspec = metadata.kernelspec as Record<string, unknown> | undefined;
  const displayName = kernelspec?.display_name;
  if (typeof displayName === 'string' && displayName.trim().length > 0) {
    return `Imported (${displayName.trim().slice(0, 100)})`;
  }
  return 'Imported notebook';
}

const CELL_SNIPPET_PREVIEW_LENGTH = 200;
const CELL_SNIPPET_MAX_COUNT = 3;

/**
 * Build the first-N-cells preview snippets. Exported so the
 * `.linguanb` importer reuses the identical band rendering.
 */
export function buildCellSnippets(
  cells: ReadonlyArray<NotebookCellV1>
): IpynbCellSnippet[] {
  const snippets: IpynbCellSnippet[] = [];
  for (const cell of cells.slice(0, CELL_SNIPPET_MAX_COUNT)) {
    if (isNotebookCodeCell(cell)) {
      snippets.push({
        kind: 'code',
        language: cell.language,
        preview: cell.source.slice(0, CELL_SNIPPET_PREVIEW_LENGTH),
        outputCount: cell.outputs.length,
      });
    } else {
      snippets.push({
        kind: 'markdown',
        preview: cell.source.slice(0, CELL_SNIPPET_PREVIEW_LENGTH),
      });
    }
  }
  return snippets;
}

/** Count code / markdown cells for the summary chip. Exported for reuse
 * by the `.linguanb` importer (always `droppedRaw: 0`). */
export function countCells(
  cells: ReadonlyArray<NotebookCellV1>,
  droppedRaw: number
): IpynbImporterPreview['cellCounts'] {
  let code = 0;
  let markdown = 0;
  for (const cell of cells) {
    if (isNotebookCodeCell(cell)) code += 1;
    else markdown += 1;
  }
  return {
    total: cells.length,
    code,
    markdown,
    droppedRaw,
  };
}

/** Pick the dominant code-cell language (null on tie / no code cells).
 * Exported for reuse by the `.linguanb` importer. */
export function pickDominantLanguage(
  cells: ReadonlyArray<NotebookCellV1>
): NotebookCellLanguage | null {
  const counts: Partial<Record<NotebookCellLanguage, number>> = {};
  let topCount = 0;
  let topLanguage: NotebookCellLanguage | null = null;
  let tie = false;
  for (const cell of cells) {
    if (!isNotebookCodeCell(cell)) continue;
    const next = (counts[cell.language] ?? 0) + 1;
    counts[cell.language] = next;
    if (next > topCount) {
      topCount = next;
      topLanguage = cell.language;
      tie = false;
    } else if (next === topCount && cell.language !== topLanguage) {
      tie = true;
    }
  }
  if (tie || topLanguage === null) return null;
  return topLanguage;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const ipynbImporterAdapter: ImporterAdapter<
  IpynbImporterPreview,
  IpynbImporterResult
> = {
  id: 'ipynb-notebook',
  titleKey: 'importPreview.importer.ipynbNotebook.title',
  descriptionKey: 'importPreview.importer.ipynbNotebook.description',
  detect: detectIpynb,
  preview: previewIpynb,
  import: (preview) => ({
    notebook: preview.notebook,
    title: preview.title,
    dominantLanguage: preview.dominantLanguage,
  }),
};
