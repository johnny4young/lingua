/**
 * Export a Lingua notebook to a Jupyter `.ipynb`
 * (nbformat v4) document, the symmetric counterpart of the
 * `.ipynb` importer (`src/shared/importers/ipynbImporter.ts`).
 *
 * Pure helper (mirrors `notebookExportToScript`): the component layer
 * wraps the JSON in a `Blob` + `URL.createObjectURL` for download. No
 * clipboard / no IPC.
 *
 * Fidelity notes:
 *   - nbformat is a single-kernel format, so `metadata.kernelspec`
 *     carries the dominant code-cell language (ignoring SQL cells when
 *     any non-SQL code cell is present). Python uses the standard
 *     `python3` / `Python 3` kernelspec so Jupyter, VS Code, Colab, and
 *     `nbconvert --execute` open and run it out of the box; JS, TS, and
 *     SQL have no single standard Jupyter kernel and keep `lingua-*`
 *     names.
 *   - To keep a Lingua→Lingua round-trip lossless for mixed-language
 *     notebooks, each code cell also stashes its real language in
 *     `metadata.lingua.language` (Jupyter ignores unknown metadata; the
 *     importer reads it back).
 *   - `execution_count` carries Lingua's Jupyter `[N]` stamp when known,
 *     else `null`.
 *   - Cells only carry text outputs, mapped to nbformat `stream` outputs
 *     (mirroring the importer's vocabulary).
 */

import {
  isNotebookCodeCell,
  isNotebookMarkdownCell,
  withoutConnectionOutputs,
  type NotebookCellLanguage,
  type NotebookCellOutputV1,
  type NotebookV1,
} from '../../../shared/notebook';
import { notebookExportFileStem } from './notebookExportFileName';

/** nbformat v4 `stream` output — the only output kind Lingua emits today. */
interface IpynbStreamOutput {
  readonly output_type: 'stream';
  readonly name: 'stdout' | 'stderr';
  readonly text: string[];
}

/**
 * nbformat v4 code cell. `metadata.lingua.language` is a Lingua-private
 * extension that the importer reads back so a mixed-language
 * notebook round-trips losslessly; standard Jupyter ignores it.
 */
interface IpynbCodeCell {
  readonly cell_type: 'code';
  readonly id: string;
  readonly metadata: { readonly lingua: { readonly language: NotebookCellLanguage } };
  readonly execution_count: number | null;
  readonly source: string[];
  readonly outputs: IpynbStreamOutput[];
}

/** nbformat v4 markdown cell. */
interface IpynbMarkdownCell {
  readonly cell_type: 'markdown';
  readonly id: string;
  readonly metadata: Record<string, never>;
  readonly source: string[];
}

type IpynbCell = IpynbCodeCell | IpynbMarkdownCell;

interface IpynbKernelSpec {
  readonly name: string;
  readonly display_name: string;
  readonly language: NotebookCellLanguage;
}

/**
 * nbformat v4 notebook document. `metadata.lingua` marks Lingua-origin
 * files for the round-trip; `kernelspec` + `language_info` make
 * the file open cleanly in real Jupyter / VS Code / Colab.
 */
interface IpynbNotebookV4 {
  readonly cells: IpynbCell[];
  readonly metadata: {
    readonly kernelspec: IpynbKernelSpec;
    readonly language_info: {
      readonly name: string;
      readonly file_extension: string;
      readonly version: string;
    };
    readonly lingua: { readonly notebookId: string; readonly exportedFrom: 'lingua' };
  };
  readonly nbformat: 4;
  readonly nbformat_minor: number;
}

/** Code cell whose language differs from the exported single-kernel metadata. */
interface NotebookIpynbIncompatibleCell {
  readonly cellNumber: number;
  readonly cellId: string;
  readonly language: NotebookCellLanguage;
}

/** Result of an `.ipynb` export — pretty-printed JSON, filename, and kernel summary. */
export interface NotebookIpynbExportResult {
  /** Pretty-printed nbformat v4 JSON, ready for a `Blob`. */
  readonly json: string;
  /** Suggested file name (kebab-cased title + `.ipynb`). */
  readonly suggestedFileName: string;
  readonly kernelLanguage: NotebookCellLanguage;
  readonly kernelDisplayName: string;
  readonly incompatibleCells: ReadonlyArray<NotebookIpynbIncompatibleCell>;
}

/** Per-language `language_info` block for Jupyter compatibility. */
const LANGUAGE_INFO: Record<
  NotebookCellLanguage,
  { name: string; file_extension: string; version: string }
> = {
  javascript: { name: 'javascript', file_extension: '.js', version: 'ES2022' },
  typescript: { name: 'typescript', file_extension: '.ts', version: '5' },
  python: { name: 'python', file_extension: '.py', version: '3' },
  sql: { name: 'sql', file_extension: '.sql', version: '' },
};

const KERNELSPEC: Record<NotebookCellLanguage, IpynbKernelSpec> = {
  javascript: {
    name: 'lingua-javascript',
    display_name: 'JavaScript (Lingua)',
    language: 'javascript',
  },
  typescript: {
    name: 'lingua-typescript',
    display_name: 'TypeScript (Lingua)',
    language: 'typescript',
  },
  python: {
    name: 'python3',
    display_name: 'Python 3',
    language: 'python',
  },
  sql: {
    name: 'lingua-sql',
    display_name: 'SQL (Lingua)',
    language: 'sql',
  },
};

/**
 * Pick the dominant code-cell language for single-kernel `.ipynb` metadata.
 * Ignores SQL cells whenever any non-SQL code cell exists, breaks ties by
 * first-seen cell order, and falls back to `'javascript'` when there are no
 * code cells.
 */
export function pickIpynbKernelLanguage(notebook: NotebookV1): NotebookCellLanguage {
  const codeCells = notebook.cells.filter(isNotebookCodeCell);
  if (codeCells.length === 0) return 'javascript';

  const nonSqlCells = codeCells.filter((cell) => cell.language !== 'sql');
  const candidates = nonSqlCells.length > 0 ? nonSqlCells : codeCells;

  const counts = new Map<NotebookCellLanguage, number>();
  for (const cell of candidates) {
    counts.set(cell.language, (counts.get(cell.language) ?? 0) + 1);
  }

  let bestLanguage: NotebookCellLanguage = 'javascript';
  let bestCount = 0;
  for (const [language, count] of counts) {
    if (count > bestCount) {
      bestLanguage = language;
      bestCount = count;
    }
  }
  return bestLanguage;
}

/**
 * Split cell text into nbformat `source` — an array where every line
 * keeps its trailing newline EXCEPT the last (the canonical Jupyter
 * shape; the importer tolerates string OR array). Empty text → `[]`.
 */
function toIpynbSource(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  return lines.map((line, idx) => (idx < lines.length - 1 ? `${line}\n` : line));
}

/** Map a Lingua text output to an nbformat `stream` output. */
function toIpynbOutput(output: NotebookCellOutputV1): IpynbStreamOutput {
  return {
    output_type: 'stream',
    name: output.stream,
    text: toIpynbSource(output.text),
  };
}

/**
 * Serialize a Lingua notebook to an nbformat v4 `.ipynb` document.
 *
 * @param notebook the notebook to export.
 * @param opts.executionOrder per-cell Jupyter `[N]` stamps; a
 *   cell absent from the map exports `execution_count: null`. The map is
 *   transient store state, so the caller (NotebookView) threads it in.
 */
export function exportNotebookAsIpynb(
  notebook: NotebookV1,
  opts: { executionOrder?: Readonly<Record<string, number>> } = {}
): NotebookIpynbExportResult {
  const executionOrder = opts.executionOrder ?? {};
  const kernelLanguage = pickIpynbKernelLanguage(notebook);
  const kernelspec = KERNELSPEC[kernelLanguage];
  const cells: IpynbCell[] = [];
  const incompatibleCells: NotebookIpynbIncompatibleCell[] = [];

  for (const [index, cell] of withoutConnectionOutputs(notebook).cells.entries()) {
    if (isNotebookMarkdownCell(cell)) {
      cells.push({
        cell_type: 'markdown',
        id: cell.id,
        metadata: {},
        source: toIpynbSource(cell.source),
      });
      continue;
    }
    if (isNotebookCodeCell(cell)) {
      if (cell.language !== kernelLanguage) {
        incompatibleCells.push({
          cellNumber: index + 1,
          cellId: cell.id,
          language: cell.language,
        });
      }
      const order = executionOrder[cell.id];
      cells.push({
        cell_type: 'code',
        id: cell.id,
        metadata: { lingua: { language: cell.language } },
        execution_count: typeof order === 'number' && Number.isFinite(order) ? order : null,
        source: toIpynbSource(cell.source),
        outputs: cell.outputs.map(toIpynbOutput),
      });
    }
  }
  const document: IpynbNotebookV4 = {
    cells,
    metadata: {
      kernelspec,
      language_info: LANGUAGE_INFO[kernelLanguage],
      lingua: { notebookId: notebook.id, exportedFrom: 'lingua' },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
  return {
    json: `${JSON.stringify(document, null, 1)}\n`,
    suggestedFileName: `${notebookExportFileStem(notebook.title)}.ipynb`,
    kernelLanguage,
    kernelDisplayName: kernelspec.display_name,
    incompatibleCells,
  };
}
