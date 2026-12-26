/**
 * `.ipynb` export serializer + round-trip against the
 * implementation importer with per-cell language preservation
 * and execution-count.
 */

import { describe, it, expect } from 'vitest';
import {
  exportNotebookAsIpynb,
  pickIpynbKernelLanguage,
} from '../../../src/renderer/components/Notebook/notebookExportToIpynb';
import { ipynbImporterAdapter } from '../../../src/shared/importers/ipynbImporter';
import type { IpynbImporterPreview } from '../../../src/shared/importers/ipynbImporter';
import type { NotebookCellV1, NotebookV1 } from '../../../src/shared/notebook';

function makeNotebook(cells: NotebookCellV1[]): NotebookV1 {
  return {
    version: 1,
    id: 'nb-test',
    title: 'My Notebook',
    createdAt: '2026-06-20T00:00:00.000Z',
    cells,
  };
}

describe('exportNotebookAsIpynb', () => {
  it('serializes code + markdown cells to nbformat v4', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'markdown', id: 'm1', source: '# Title\nHello' },
        {
          kind: 'code',
          id: 'c1',
          language: 'typescript',
          source: 'const x: number = 1;',
          outputs: [{ kind: 'text', stream: 'stdout', text: '1' }],
        },
      ])
    );
    const doc = JSON.parse(result.json);
    expect(doc.nbformat).toBe(4);
    expect(doc.cells).toHaveLength(2);
    expect(doc.cells[0].cell_type).toBe('markdown');
    expect(doc.cells[0].id).toBe('m1');
    expect(doc.cells[1].cell_type).toBe('code');
    expect(doc.cells[1].id).toBe('c1');
    expect(doc.cells[1].source.join('')).toBe('const x: number = 1;');
    // per-cell language stashed in private metadata.
    expect(doc.cells[1].metadata.lingua.language).toBe('typescript');
    expect(doc.cells[1].outputs[0]).toMatchObject({
      output_type: 'stream',
      name: 'stdout',
    });
    expect(doc.metadata.kernelspec.language).toBe('typescript');
    expect(doc.metadata.lingua.exportedFrom).toBe('lingua');
    expect(result.suggestedFileName).toBe('my-notebook.ipynb');
  });

  it('multi-line source becomes an nbformat line array (newline-terminated except last)', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'c1', language: 'javascript', source: 'a\nb\nc', outputs: [] },
      ])
    );
    const doc = JSON.parse(result.json);
    expect(doc.cells[0].source).toEqual(['a\n', 'b\n', 'c']);
  });

  it('exports execution_count from the [N] map, null when unknown', () => {
    const stamped = JSON.parse(
      exportNotebookAsIpynb(
        makeNotebook([
          { kind: 'code', id: 'c1', language: 'javascript', source: 'x', outputs: [] },
        ]),
        { executionOrder: { c1: 3 } }
      ).json
    );
    expect(stamped.cells[0].execution_count).toBe(3);
    const unstamped = JSON.parse(
      exportNotebookAsIpynb(
        makeNotebook([{ kind: 'code', id: 'c1', language: 'javascript', source: 'x', outputs: [] }])
      ).json
    );
    expect(unstamped.cells[0].execution_count).toBeNull();
  });

  it('round-trips through the importer, preserving mixed per-cell languages', () => {
    const original = makeNotebook([
      { kind: 'code', id: 'c1', language: 'javascript', source: 'const a = 1;', outputs: [] },
      {
        kind: 'code',
        id: 'c2',
        language: 'typescript',
        source: 'const b: number = 2;',
        outputs: [],
      },
      { kind: 'markdown', id: 'm1', source: '# Notes' },
    ]);
    const json = exportNotebookAsIpynb(original).json;
    const outcome = ipynbImporterAdapter.preview(json);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    const cells = preview.notebook.cells;
    expect(cells.map((c) => c.kind)).toEqual(['code', 'code', 'markdown']);
    expect(cells.map((c) => c.id)).toEqual(['c1', 'c2', 'm1']);
    const code = cells.filter((c) => c.kind === 'code');
    // The kernelspec is single-language, but the per-cell
    // metadata kept c2 as TypeScript across the round-trip.
    if (code[0]?.kind === 'code') expect(code[0].language).toBe('javascript');
    if (code[1]?.kind === 'code') expect(code[1].language).toBe('typescript');
    if (code[0]?.kind === 'code') expect(code[0].source).toBe('const a = 1;');
  });

  it('leaves out outputs read from a database connection', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([
        {
          kind: 'code',
          id: 'c1',
          language: 'sql',
          source: "SELECT * FROM remote('prod', 'SELECT 1');",
          outputs: [
            { kind: 'text', stream: 'stdout', text: '[{"secret":1}]', fromConnection: true },
          ],
        },
      ])
    );
    expect(JSON.parse(result.json).cells[0].outputs).toEqual([]);
  });

  it('round-trips stdout/stderr stream outputs', () => {
    const json = exportNotebookAsIpynb(
      makeNotebook([
        {
          kind: 'code',
          id: 'c1',
          language: 'javascript',
          source: 'console.log(1)',
          outputs: [
            { kind: 'text', stream: 'stdout', text: 'hello' },
            { kind: 'text', stream: 'stderr', text: 'oops' },
          ],
        },
      ])
    ).json;
    const outcome = ipynbImporterAdapter.preview(json);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    const cell = preview.notebook.cells.find((c) => c.kind === 'code');
    if (cell?.kind !== 'code') throw new Error('expected a code cell');
    expect(cell.outputs.find((o) => o.stream === 'stdout')?.text).toBe('hello');
    expect(cell.outputs.find((o) => o.stream === 'stderr')?.text).toBe('oops');
  });

  it('exports a markdown-only notebook as valid nbformat the importer accepts', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([{ kind: 'markdown', id: 'm1', source: 'just notes' }])
    );
    expect(result.kernelLanguage).toBe('javascript');
    expect(result.incompatibleCells).toEqual([]);
    expect(ipynbImporterAdapter.detect(result.json)).toBe(true);
    const outcome = ipynbImporterAdapter.preview(result.json);
    expect(outcome.ok).toBe(true);
  });

  it('uses the standard python3 kernelspec for Python-only notebooks', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'p1', language: 'python', source: 'print(2 + 2)', outputs: [] },
      ])
    );
    const doc = JSON.parse(result.json);
    expect(doc.metadata.kernelspec).toEqual({
      name: 'python3',
      display_name: 'Python 3',
      language: 'python',
    });
    expect(doc.metadata.language_info).toEqual({
      name: 'python',
      file_extension: '.py',
      version: '3',
    });
    expect(result.kernelLanguage).toBe('python');
    expect(result.kernelDisplayName).toBe('Python 3');
    expect(result.incompatibleCells).toEqual([]);
  });

  it('picks Python over SQL in mixed Python + SQL notebooks and reports 1-based incompatible cells', () => {
    const twoPyOneSql = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'markdown', id: 'm1', source: '# Analysis' },
        { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
        { kind: 'code', id: 'p2', language: 'python', source: 'print(x)', outputs: [] },
      ])
    );
    expect(JSON.parse(twoPyOneSql.json).metadata.kernelspec).toEqual({
      name: 'python3',
      display_name: 'Python 3',
      language: 'python',
    });
    expect(twoPyOneSql.incompatibleCells).toEqual([
      { cellNumber: 3, cellId: 's1', language: 'sql' },
    ]);

    const onePyThreeSql = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
        { kind: 'code', id: 's2', language: 'sql', source: 'SELECT 2;', outputs: [] },
        { kind: 'code', id: 'p1', language: 'python', source: 'print(1)', outputs: [] },
        { kind: 'code', id: 's3', language: 'sql', source: 'SELECT 3;', outputs: [] },
      ])
    );
    expect(JSON.parse(onePyThreeSql.json).metadata.kernelspec.name).toBe('python3');
    expect(onePyThreeSql.incompatibleCells).toEqual([
      { cellNumber: 1, cellId: 's1', language: 'sql' },
      { cellNumber: 2, cellId: 's2', language: 'sql' },
      { cellNumber: 4, cellId: 's3', language: 'sql' },
    ]);
  });

  it('keeps lingua-sql for SQL-only notebooks with no incompatible cells', () => {
    const result = exportNotebookAsIpynb(
      makeNotebook([{ kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] }])
    );
    expect(JSON.parse(result.json).metadata.kernelspec).toEqual({
      name: 'lingua-sql',
      display_name: 'SQL (Lingua)',
      language: 'sql',
    });
    expect(result.kernelLanguage).toBe('sql');
    expect(result.kernelDisplayName).toBe('SQL (Lingua)');
    expect(result.incompatibleCells).toEqual([]);
  });

  it('picks TypeScript or JavaScript over SQL and reports SQL cells as incompatible', () => {
    const tsSql = exportNotebookAsIpynb(
      makeNotebook([
        {
          kind: 'code',
          id: 't1',
          language: 'typescript',
          source: 'const n: number = 1;',
          outputs: [],
        },
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
      ])
    );
    expect(JSON.parse(tsSql.json).metadata.kernelspec).toEqual({
      name: 'lingua-typescript',
      display_name: 'TypeScript (Lingua)',
      language: 'typescript',
    });
    expect(tsSql.incompatibleCells).toEqual([{ cellNumber: 2, cellId: 's1', language: 'sql' }]);

    const jsSql = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'j1', language: 'javascript', source: 'const n = 1;', outputs: [] },
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
      ])
    );
    expect(JSON.parse(jsSql.json).metadata.kernelspec).toEqual({
      name: 'lingua-javascript',
      display_name: 'JavaScript (Lingua)',
      language: 'javascript',
    });
    expect(jsSql.incompatibleCells).toEqual([{ cellNumber: 2, cellId: 's1', language: 'sql' }]);
  });

  it('picks the dominant non-SQL language and breaks ties by first-seen cell order', () => {
    const clearWinner = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'j1', language: 'javascript', source: '1', outputs: [] },
        { kind: 'code', id: 'p1', language: 'python', source: '1', outputs: [] },
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
        { kind: 'code', id: 'p2', language: 'python', source: '2', outputs: [] },
      ])
    );
    expect(clearWinner.kernelLanguage).toBe('python');
    expect(clearWinner.incompatibleCells).toEqual([
      { cellNumber: 1, cellId: 'j1', language: 'javascript' },
      { cellNumber: 3, cellId: 's1', language: 'sql' },
    ]);

    const pythonFirstTie = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'p1', language: 'python', source: '1', outputs: [] },
        { kind: 'code', id: 'j1', language: 'javascript', source: '1', outputs: [] },
      ])
    );
    expect(pythonFirstTie.kernelLanguage).toBe('python');
    expect(pythonFirstTie.incompatibleCells).toEqual([
      { cellNumber: 2, cellId: 'j1', language: 'javascript' },
    ]);

    const jsFirstTie = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'code', id: 'j1', language: 'javascript', source: '1', outputs: [] },
        { kind: 'code', id: 'p1', language: 'python', source: '1', outputs: [] },
      ])
    );
    expect(jsFirstTie.kernelLanguage).toBe('javascript');
    expect(
      pickIpynbKernelLanguage(
        makeNotebook([
          { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
          { kind: 'code', id: 'p1', language: 'python', source: '1', outputs: [] },
        ])
      )
    ).toBe('python');
    expect(jsFirstTie.incompatibleCells).toEqual([
      { cellNumber: 2, cellId: 'p1', language: 'python' },
    ]);
  });

  it('round-trips a mixed Python, SQL, JavaScript, and Markdown notebook with zero unknown-language warnings', () => {
    const exported = exportNotebookAsIpynb(
      makeNotebook([
        { kind: 'markdown', id: 'm1', source: '# Mix' },
        { kind: 'code', id: 'p1', language: 'python', source: 'print(1)', outputs: [] },
        { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
        { kind: 'code', id: 'j1', language: 'javascript', source: 'console.log(1)', outputs: [] },
      ])
    );
    const outcome = ipynbImporterAdapter.preview(exported.json);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.warnings).not.toContain('ipynb-unknown-language');
    expect(preview.warnings).toEqual([]);
    expect(
      preview.notebook.cells
        .filter((c) => c.kind === 'code')
        .map((c) => (c.kind === 'code' ? c.language : null))
    ).toEqual(['python', 'sql', 'javascript']);
  });

  it.each([
    ['lingua-python', 'Python (Lingua)', 'python'],
    ['lingua-javascript', 'JavaScript (Lingua)', 'javascript'],
    ['lingua-typescript', 'TypeScript (Lingua)', 'typescript'],
    ['lingua-sql', 'SQL (Lingua)', 'sql'],
  ] as const)('still imports legacy %s .ipynb exports cleanly', (name, displayName, language) => {
    const legacyDoc = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { name, display_name: displayName, language },
        lingua: { notebookId: 'legacy-nb', exportedFrom: 'lingua' },
      },
      cells: [
        {
          cell_type: 'code',
          id: 'c1',
          metadata: { lingua: { language } },
          execution_count: null,
          source: ['x'],
          outputs: [],
        },
      ],
    });
    const outcome = ipynbImporterAdapter.preview(legacyDoc);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.warnings).toEqual([]);
    const cell = preview.notebook.cells[0];
    expect(cell?.kind).toBe('code');
    if (cell?.kind === 'code') expect(cell.language).toBe(language);
  });
});
