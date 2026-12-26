/**
 * `.ipynb` importer adapter coverage.
 *
 * Pins the closed-enum outcomes, the cell-mapping table, language
 * inference, the lossy-warning surface, and the rejection paths.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ipynbImporterAdapter,
  mapWarningToTelemetryKind,
  MAX_IPYNB_SOURCE_BYTES,
  previewIpynbWithLanguage,
  type IpynbImporterPreview,
  type IpynbImporterResult,
} from '../../../src/shared/importers/ipynbImporter';
import {
  parseNotebook,
  serializeNotebook,
  MAX_CELLS_PER_NOTEBOOK,
  MAX_NOTEBOOK_BYTES,
} from '../../../src/shared/notebook';

const FIXTURE_ROOT = resolve(__dirname, '../../fixtures/ipynb');

function loadFixture(name: string): string {
  return readFileSync(resolve(FIXTURE_ROOT, name), 'utf-8');
}

describe('ipynbImporterAdapter — surface', () => {
  it('declares the canonical id + i18n keys', () => {
    expect(ipynbImporterAdapter.id).toBe('ipynb-notebook');
    expect(ipynbImporterAdapter.titleKey).toBe(
      'importPreview.importer.ipynbNotebook.title'
    );
    expect(ipynbImporterAdapter.descriptionKey).toBe(
      'importPreview.importer.ipynbNotebook.description'
    );
  });
});

describe('ipynbImporterAdapter.detect', () => {
  it('claims a real Jupyter v4 payload', () => {
    expect(ipynbImporterAdapter.detect(loadFixture('hello-python.ipynb'))).toBe(true);
  });

  it('claims a stripped JSON that mentions nbformat near the start', () => {
    expect(
      ipynbImporterAdapter.detect('{ "nbformat": 4, "cells": [] }')
    ).toBe(true);
  });

  it('claims valid notebooks even when metadata pushes cells beyond the initial probe window', () => {
    const source = JSON.stringify({
      metadata: { title: 'x'.repeat(5_000) },
      nbformat: 4,
      cells: [],
    });

    expect(ipynbImporterAdapter.detect(source)).toBe(true);
  });

  it('rejects a cURL command', () => {
    expect(ipynbImporterAdapter.detect('curl https://example.com')).toBe(false);
  });

  it('rejects non-JSON / non-object input', () => {
    expect(ipynbImporterAdapter.detect('not json')).toBe(false);
    expect(ipynbImporterAdapter.detect('[1, 2, 3]')).toBe(false);
    expect(ipynbImporterAdapter.detect('')).toBe(false);
  });

  it('rejects an unrelated JSON shape', () => {
    expect(
      ipynbImporterAdapter.detect(JSON.stringify({ hello: 'world' }))
    ).toBe(false);
  });

  it('rejects non-notebook JSON with a top-level cells key and no nbformat', () => {
    expect(
      ipynbImporterAdapter.detect('{"cells": [{"id": 1}]}')
    ).toBe(false);
  });

  it('claims a >256 KiB notebook when metadata precedes nbformat and cells', () => {
    const source = JSON.stringify({
      metadata: { title: 'Big', notes: 'x'.repeat(300_000) },
      nbformat: 4,
      cells: [],
    });
    expect(ipynbImporterAdapter.detect(source)).toBe(true);
  });

  it('claims a >4 MiB notebook even when nbformat precedes >16 KiB of trailing metadata', () => {
    const source = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          source: ['print(1)'],
          outputs: [
            {
              output_type: 'display_data',
              data: { 'image/png': 'A'.repeat(MAX_IPYNB_SOURCE_BYTES + 10_000) },
            },
          ],
        },
      ],
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { trailing: 'z'.repeat(24_000) },
    });
    expect(ipynbImporterAdapter.detect(source)).toBe(true);
  });

  it('rejects JSON with nested nbformat keys, escaped nbformat strings, or top-level string values', () => {
    expect(
      ipynbImporterAdapter.detect(
        JSON.stringify({
          info: { schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
          extra: { nbformat: 4 },
          item: [],
        })
      )
    ).toBe(false);
    expect(
      ipynbImporterAdapter.detect(
        JSON.stringify({
          name: 'demo',
          code: 'const s = "{\\"nbformat\\": 4}"; const b = "}";',
        })
      )
    ).toBe(false);
    expect(
      ipynbImporterAdapter.detect(JSON.stringify({ key: 'nbformat', other: 1 }))
    ).toBe(false);
  });

  it('claims a >256 KiB notebook when top-level nbformat appears at the very end after cells with braces and escapes', () => {
    const source = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          source: ['const s = "\\"{}[]\\\\";\n', 'x'.repeat(300_000)],
          outputs: [],
        },
      ],
      nbformat: 4,
    });
    expect(ipynbImporterAdapter.detect(source)).toBe(true);
  });
});

describe('ipynbImporterAdapter.preview — happy paths', () => {
  it('maps a Python hello-world notebook with outputs', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('hello-python.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.kind).toBe('ipynb-notebook');
    expect(preview.cellCounts.total).toBe(3);
    expect(preview.cellCounts.code).toBe(2);
    expect(preview.cellCounts.markdown).toBe(1);
    expect(preview.cellCounts.droppedRaw).toBe(0);
    expect(preview.dominantLanguage).toBe('python');
    // execute_result stripped warning is expected when execute_result fires.
    expect(preview.warnings).toContain('ipynb-execute-result-stripped');
  });

  it('drops raw cells with the closed-enum warning', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('mixed-markdown.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.cellCounts.droppedRaw).toBe(1);
    expect(preview.warnings).toContain('ipynb-raw-cell-dropped');
    expect(preview.dominantLanguage).toBe('javascript');
  });

  it('drops rich (image/png) outputs and surfaces an error traceback as stderr', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('with-outputs.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.warnings).toContain('ipynb-rich-output-dropped');
    const codeCells = preview.notebook.cells.filter((c) => c.kind === 'code');
    expect(codeCells).toHaveLength(1);
    const cell = codeCells[0]!;
    if (cell.kind !== 'code') throw new Error('expected code cell');
    const stderr = cell.outputs.find((o) => o.stream === 'stderr');
    expect(stderr?.text).toContain('ValueError');
  });

  it('warns when execution_count metadata is dropped even without execute_result output', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { language: 'python' } },
        cells: [
          {
            cell_type: 'code',
            execution_count: 7,
            source: ['print("hi")'],
            outputs: [{ output_type: 'stream', name: 'stdout', text: 'hi\n' }],
          },
        ],
      })
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.warnings).toContain(
      'ipynb-execute-result-stripped'
    );
  });

  it('inherits the kernelspec language for code cells', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('hello-python.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    const code = preview.notebook.cells.find((c) => c.kind === 'code');
    if (!code || code.kind !== 'code') throw new Error('expected code cell');
    expect(code.language).toBe('python');
  });

  it('a per-cell metadata.lingua.language wins over the kernelspec', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { language: 'javascript' } },
        cells: [
          { cell_type: 'code', source: ['const a = 1;'], outputs: [] },
          {
            cell_type: 'code',
            metadata: { lingua: { language: 'typescript' } },
            source: ['const b: number = 2;'],
            outputs: [],
          },
          {
            cell_type: 'code',
            metadata: { lingua: { language: 'ruby' } },
            source: ['const c = 3;'],
            outputs: [],
          },
        ],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const code = (outcome.preview as IpynbImporterPreview).notebook.cells.filter(
      (c) => c.kind === 'code'
    );
    // No metadata → kernelspec language.
    if (code[0]?.kind === 'code') expect(code[0].language).toBe('javascript');
    // Valid per-cell metadata wins.
    if (code[1]?.kind === 'code') expect(code[1].language).toBe('typescript');
    // Unsupported per-cell language → falls back to the kernelspec.
    if (code[2]?.kind === 'code') expect(code[2].language).toBe('javascript');
  });

  it('preserves reusable Lingua cell ids and regenerates unsafe ones', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { language: 'javascript' } },
        cells: [
          { cell_type: 'markdown', id: 'm1', source: ['# Notes'] },
          { cell_type: 'code', id: 'c1', source: ['const a = 1;'], outputs: [] },
          { cell_type: 'code', id: 'Bad_ID', source: ['const b = 2;'], outputs: [] },
          { cell_type: 'code', id: 'c1', source: ['const c = 3;'], outputs: [] },
        ],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const cells = (outcome.preview as IpynbImporterPreview).notebook.cells;
    expect(cells[0]?.id).toBe('m1');
    expect(cells[1]?.id).toBe('c1');
    expect(cells[2]?.id).toMatch(/^cell-2-[a-z0-9]{4}$/);
    expect(cells[3]?.id).toMatch(/^cell-3-[a-z0-9]{4}$/);
  });

  it('round-trips through parseNotebook', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('hello-python.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const result = ipynbImporterAdapter.import(
      outcome.preview
    ) as IpynbImporterResult;
    expect(parseNotebook(result.notebook).ok).toBe(true);
  });
});

describe('ipynbImporterAdapter.preview — language inference', () => {
  function payload(language: unknown): string {
    return JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { kernelspec: { language } },
      cells: [
        { cell_type: 'code', source: ['x = 1'], outputs: [] },
      ],
    });
  }

  it('maps "python3" alias to python', () => {
    const outcome = ipynbImporterAdapter.preview(payload('python3'));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.dominantLanguage).toBe('python');
    expect(preview.warnings).not.toContain('ipynb-unknown-language');
  });

  it('falls back to javascript + warning for an unsupported language', () => {
    const outcome = ipynbImporterAdapter.preview(payload('cobol'));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.dominantLanguage).toBe('javascript');
    expect(preview.warnings).toContain('ipynb-unknown-language');
  });

  it('does NOT emit the unknown-language warning when kernelspec is absent and there are no code cells', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.warnings).not.toContain('ipynb-unknown-language');
    expect(preview.needsLanguageSelection).toBe(false);
  });

  it('does NOT emit unknown-language or request a picker for unsupported kernel with 0 code cells', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: 'ir', language: 'R' } },
        cells: [{ cell_type: 'markdown', source: ['# Notes only'] }],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.warnings).not.toContain('ipynb-unknown-language');
    expect(outcome.preview.needsLanguageSelection).toBe(false);
  });

  it('resolves Google Colab notebooks via language_info.name and kernelspec.name without warning', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('colab-python.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.dominantLanguage).toBe('python');
    expect(outcome.preview.selectedLanguage).toBe('python');
    expect(outcome.preview.needsLanguageSelection).toBe(false);
    expect(outcome.preview.warnings).not.toContain('ipynb-unknown-language');
  });

  it('resolves language_info.name and kernelspec.name aliases with proper precedence', () => {
    const cases: Array<{ metadata: Record<string, unknown>; expected: string }> = [
      { metadata: { language_info: { name: 'python' } }, expected: 'python' },
      { metadata: { language_info: { name: 'python3.11' } }, expected: 'python' },
      { metadata: { kernelspec: { name: 'python3' } }, expected: 'python' },
      { metadata: { kernelspec: { name: 'lingua-python' } }, expected: 'python' },
      { metadata: { kernelspec: { name: 'ipykernel' } }, expected: 'python' },
      { metadata: { kernelspec: { name: 'pyodide' } }, expected: 'python' },
      { metadata: { kernelspec: { name: 'tslab' } }, expected: 'typescript' },
      { metadata: { kernelspec: { name: 'itypescript' } }, expected: 'typescript' },
      { metadata: { kernelspec: { name: 'deno' } }, expected: 'typescript' },
      { metadata: { kernelspec: { name: 'ijavascript' } }, expected: 'javascript' },
      { metadata: { kernelspec: { name: 'javascript-node' } }, expected: 'javascript' },
      { metadata: { kernelspec: { name: 'lingua-sql' } }, expected: 'sql' },
      { metadata: { kernelspec: { language: 'Python 3' } }, expected: 'python' },
      { metadata: { kernelspec: { language: 'IPython 3' } }, expected: 'python' },
      { metadata: { kernelspec: { language: 'ipython3' } }, expected: 'python' },
      { metadata: { kernelspec: { language: 'python 3.11' } }, expected: 'python' },
      // Empty kernelspec.language falls through to language_info.name.
      {
        metadata: {
          kernelspec: { language: '', name: 'ir' },
          language_info: { name: 'python' },
        },
        expected: 'python',
      },
      // kernelspec.language takes precedence over language_info.name.
      {
        metadata: {
          kernelspec: { language: 'typescript' },
          language_info: { name: 'python' },
        },
        expected: 'typescript',
      },
    ];

    for (const { metadata, expected } of cases) {
      const outcome = ipynbImporterAdapter.preview(
        JSON.stringify({
          nbformat: 4,
          metadata,
          cells: [{ cell_type: 'code', source: ['x = 1'], outputs: [] }],
        })
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.preview.dominantLanguage).toBe(expected);
      expect(outcome.preview.selectedLanguage).toBe(expected);
      expect(outcome.preview.needsLanguageSelection).toBe(false);
      expect(outcome.preview.warnings).not.toContain('ipynb-unknown-language');
    }
  });

  it('does NOT fall through to stale language_info or kernelspec.name when an explicit language is unsupported', () => {
    const cases: Array<Record<string, unknown>> = [
      { kernelspec: { name: 'python3', language: 'R' } },
      { kernelspec: { name: 'ir', language: 'R' }, language_info: { name: 'python' } },
      { kernelspec: { name: 'python3' }, language_info: { name: 'julia' } },
    ];

    for (const metadata of cases) {
      const outcome = ipynbImporterAdapter.preview(
        JSON.stringify({
          nbformat: 4,
          metadata,
          cells: [{ cell_type: 'code', source: ['x <- 1'], outputs: [] }],
        })
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.preview.needsLanguageSelection).toBe(true);
      expect(outcome.preview.dominantLanguage).toBe('javascript');
      expect(outcome.preview.warnings).toContain('ipynb-unknown-language');
    }
  });

  it('flags no-kernelspec.ipynb with code cells for language selection and warns until overridden', () => {
    const raw = loadFixture('no-kernelspec.ipynb');
    const initial = ipynbImporterAdapter.preview(raw);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.preview.dominantLanguage).toBe('javascript');
    expect(initial.preview.selectedLanguage).toBe('javascript');
    expect(initial.preview.needsLanguageSelection).toBe(true);
    expect(initial.preview.warnings).toContain('ipynb-unknown-language');

    const overridden = previewIpynbWithLanguage(raw, 'python');
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    expect(overridden.preview.dominantLanguage).toBe('python');
    expect(overridden.preview.selectedLanguage).toBe('python');
    expect(overridden.preview.needsLanguageSelection).toBe(true);
    expect(overridden.preview.warnings).not.toContain('ipynb-unknown-language');
    expect(overridden.preview.cellSnippets[0]?.language).toBe('python');
  });

  it('keeps per-cell metadata.lingua.language ahead of user-selected fallback language', () => {
    const raw = JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        { cell_type: 'code', source: ['SELECT 1;'], outputs: [], metadata: { lingua: { language: 'sql' } } },
        { cell_type: 'code', source: ['!pip install numpy'], outputs: [] },
      ],
    });
    const overridden = previewIpynbWithLanguage(raw, 'python');
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    const codeCells = overridden.preview.notebook.cells.filter((c) => c.kind === 'code');
    expect(codeCells[0]?.kind === 'code' ? codeCells[0].language : null).toBe('sql');
    expect(codeCells[1]?.kind === 'code' ? codeCells[1].language : null).toBe('python');
    expect(overridden.preview.warnings).toContain('ipynb-magic-command');
  });

  it('imports a 1 MiB image/png notebook and markdown attachments cleanly after stripping', () => {
    const source = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        title: 'Embedded Plots',
        kernelspec: { name: 'python3', display_name: 'Python 3' },
        language_info: { name: 'python' },
      },
      cells: [
        {
          cell_type: 'markdown',
          source: ['# Plot\n![chart](attachment:chart.png)'],
          attachments: {
            'chart.png': { 'image/png': 'B'.repeat(200_000) },
          },
        },
        {
          cell_type: 'code',
          source: ['print("ok")'],
          outputs: [
            {
              output_type: 'display_data',
              data: {
                'image/png': 'A'.repeat(1_050_000),
                'text/plain': ['<Figure>'],
              },
            },
          ],
        },
      ],
    });

    expect(ipynbImporterAdapter.detect(source)).toBe(true);
    const outcome = ipynbImporterAdapter.preview(source);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.warnings).toContain('ipynb-rich-output-dropped');
    expect(serializeNotebook(outcome.preview.notebook)).not.toBeNull();
    expect(parseNotebook(outcome.preview.notebook).ok).toBe(true);
  });

  it('warns for markdown attachments even when no code outputs are present', () => {
    const source = JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: 'markdown',
          source: ['# Image'],
          attachments: { 'fig.png': { 'image/png': 'AAAA' } },
        },
      ],
    });
    const outcome = ipynbImporterAdapter.preview(source);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.preview.warnings).toContain('ipynb-rich-output-dropped');
  });

  it('detects unsupported Jupyter magics in Python cells without false positives', () => {
    const positiveCases = [
      '!pip install numpy',
      '!!ls -la',
      '%matplotlib inline',
      '%%bash\necho hi',
      'files = !ls',
      't = %timeit -o f()',
      '# """\n!pip install pandas',
      'sep = \'"""\'\n%matplotlib inline',
      'doc = """line\\\\"""\n!ls',
    ];
    for (const code of positiveCases) {
      const outcome = ipynbImporterAdapter.preview(
        JSON.stringify({
          nbformat: 4,
          metadata: { kernelspec: { language: 'python' } },
          cells: [{ cell_type: 'code', source: [code], outputs: [] }],
        })
      );
      expect(outcome.ok, `expected ok for ${code}`).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.preview.warnings, `expected magic warning for: ${code}`).toContain(
        'ipynb-magic-command'
      );
    }

    const negativePythonCases = [
      '# !pip install numpy',
      '"""\n%matplotlib inline\n!ls\n"""',
      "'''\n%%bash\n'''",
      'if x\n!= 0:',
      '  % name',
      'x = a % b',
      'x != y',
      'doc = """not closed \\"""\n!pip install x\n"""',
    ];
    for (const code of negativePythonCases) {
      const outcome = ipynbImporterAdapter.preview(
        JSON.stringify({
          nbformat: 4,
          metadata: { kernelspec: { language: 'python' } },
          cells: [{ cell_type: 'code', source: [code], outputs: [] }],
        })
      );
      expect(outcome.ok, `expected ok for ${code}`).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.preview.warnings, `unexpected magic warning for: ${code}`).not.toContain(
        'ipynb-magic-command'
      );
    }

    // Never warn on JS/TS/SQL where `!flag` is standard syntax.
    const jsOutcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        metadata: { kernelspec: { language: 'javascript' } },
        cells: [{ cell_type: 'code', source: ['!ready && init()'], outputs: [] }],
      })
    );
    expect(jsOutcome.ok).toBe(true);
    if (jsOutcome.ok) {
      expect(jsOutcome.preview.warnings).not.toContain('ipynb-magic-command');
    }
  });

  it('keeps the summary chip consistent with the seeded notebook for an empty .ipynb', () => {
    // Regression: an empty (or all-raw) notebook falls back to the
    // seeded blank notebook so the user lands on a runnable canvas.
    // The summary chip, the snippet band, and the committed notebook
    // must all agree — previously `cellCounts.total` reported 0 while
    // the band + notebook showed the 2 seeded cells.
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4, metadata: {}, cells: [] })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    expect(preview.cellCounts.total).toBe(preview.notebook.cells.length);
    expect(preview.cellSnippets.length).toBe(
      Math.min(preview.notebook.cells.length, 3)
    );
    expect(
      preview.cellCounts.code + preview.cellCounts.markdown
    ).toBe(preview.notebook.cells.length);
    expect(preview.notebook.cells.length).toBeGreaterThan(0);
  });

  it('reports dropped raw count alongside the seeded fallback for an all-raw .ipynb', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        metadata: {},
        cells: [
          { cell_type: 'raw', source: 'raw payload' },
          { cell_type: 'raw', source: 'another raw' },
        ],
      })
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const preview = outcome.preview as IpynbImporterPreview;
    // Both raw cells are dropped; the user gets the seeded notebook.
    expect(preview.cellCounts.droppedRaw).toBe(2);
    expect(preview.cellCounts.total).toBe(preview.notebook.cells.length);
    expect(preview.warnings).toContain('ipynb-raw-cell-dropped');
  });
});

describe('ipynbImporterAdapter.preview — reject paths', () => {
  it('empty-input on a blank source', () => {
    const outcome = ipynbImporterAdapter.preview('   ');
    expect(outcome).toEqual({ ok: false, reason: 'empty-input' });
  });

  it('source-oversized when raw source exceeds MAX_IPYNB_SOURCE_BYTES, but accepts exact boundary', () => {
    const huge = 'x'.repeat(MAX_IPYNB_SOURCE_BYTES + 1);
    const outcome = ipynbImporterAdapter.preview(huge);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('unsupported-feature');
      expect(outcome.detail).toBe('source-oversized');
    }

    const prefix = '{"nbformat":4,"metadata":{"pad":"';
    const suffix = '"},"cells":[]}';
    const exact = `${prefix}${'a'.repeat(MAX_IPYNB_SOURCE_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(exact.length).toBe(MAX_IPYNB_SOURCE_BYTES);
    const boundaryOutcome = ipynbImporterAdapter.preview(exact);
    expect(boundaryOutcome.ok).toBe(true);
  });

  it('short-circuits source.length > MAX_IPYNB_SOURCE_BYTES without invoking TextEncoder.prototype.encode', () => {
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const outcome = previewIpynbWithLanguage('a'.repeat(MAX_IPYNB_SOURCE_BYTES + 1));
      expect(outcome).toEqual({
        ok: false,
        reason: 'unsupported-feature',
        detail: 'source-oversized',
      });
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it('source-oversized when raw UTF-8 bytes exceed MAX_IPYNB_SOURCE_BYTES', () => {
    const hugePad = 'é'.repeat(Math.ceil(MAX_IPYNB_SOURCE_BYTES / 2));
    const source = JSON.stringify({
      nbformat: 4,
      metadata: { pad: hugePad },
      cells: [],
    });

    expect(source.length).toBeLessThan(MAX_IPYNB_SOURCE_BYTES);
    expect(new TextEncoder().encode(source).length).toBeGreaterThan(
      MAX_IPYNB_SOURCE_BYTES
    );

    const outcome = ipynbImporterAdapter.preview(source);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('unsupported-feature');
    expect(outcome.detail).toBe('source-oversized');
  });

  it('oversized when post-strip NotebookV1 exceeds MAX_NOTEBOOK_BYTES (ASCII, UTF-8, and stream outputs)', () => {
    // 1. ASCII code cells > 256 KiB total while raw file < 4 MiB.
    const asciiCells = Array.from({ length: 10 }, () => ({
      cell_type: 'code',
      source: ['a'.repeat(30_000)],
      outputs: [],
    }));
    const asciiOutcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4, metadata: { kernelspec: { language: 'python' } }, cells: asciiCells })
    );
    expect(asciiOutcome.ok).toBe(false);
    if (!asciiOutcome.ok) {
      expect(asciiOutcome.reason).toBe('unsupported-feature');
      expect(asciiOutcome.detail).toBe('oversized');
    }

    // 2. Multi-byte UTF-8 code cells > 256 KiB bytes with < 256 KiB chars.
    const utf8Cells = Array.from({ length: 10 }, () => ({
      cell_type: 'code',
      source: ['é'.repeat(15_000)],
      outputs: [],
    }));
    const utf8Raw = JSON.stringify({
      nbformat: 4,
      metadata: { kernelspec: { language: 'python' } },
      cells: utf8Cells,
    });
    expect(utf8Raw.length).toBeLessThan(MAX_NOTEBOOK_BYTES);
    const utf8Outcome = ipynbImporterAdapter.preview(utf8Raw);
    expect(utf8Outcome.ok).toBe(false);
    if (!utf8Outcome.ok) {
      expect(utf8Outcome.reason).toBe('unsupported-feature');
      expect(utf8Outcome.detail).toBe('oversized');
    }

    // 3. Long preserved stream text outputs pushing NotebookV1 > 256 KiB.
    const streamCells = Array.from({ length: 10 }, () => ({
      cell_type: 'code',
      source: ['print(1)'],
      outputs: [
        { output_type: 'stream', name: 'stdout', text: 'o'.repeat(16_000) },
        { output_type: 'stream', name: 'stdout', text: 'p'.repeat(16_000) },
      ],
    }));
    const streamOutcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4, metadata: { kernelspec: { language: 'python' } }, cells: streamCells })
    );
    expect(streamOutcome.ok).toBe(false);
    if (!streamOutcome.ok) {
      expect(streamOutcome.reason).toBe('unsupported-feature');
      expect(streamOutcome.detail).toBe('oversized');
    }
  });

  it('malformed when the JSON does not parse', () => {
    const outcome = ipynbImporterAdapter.preview('{not json');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
    expect(outcome.detail).toBe('malformed-json');
  });

  it('invalid-shape when cells field is missing', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4 })
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
    expect(outcome.detail).toBe('invalid-shape');
  });

  it('invalid-shape when a cell entry is not an object', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4, cells: [null] })
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
    expect(outcome.detail).toBe('invalid-shape');
  });

  it('invalid-shape when a cell type is unknown', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({
        nbformat: 4,
        cells: [{ cell_type: 'future-cell', source: ['x'] }],
      })
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
    expect(outcome.detail).toBe('invalid-shape');
  });

  it('wrong-version for nbformat 3', () => {
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 3, cells: [] })
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('unsupported-feature');
    expect(outcome.detail).toBe('wrong-version');
  });

  it('too-many-cells beyond the schema cap', () => {
    const cells = Array.from(
      { length: MAX_CELLS_PER_NOTEBOOK + 1 },
      () => ({ cell_type: 'markdown', source: ['x'] })
    );
    const outcome = ipynbImporterAdapter.preview(
      JSON.stringify({ nbformat: 4, cells })
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('unsupported-feature');
    expect(outcome.detail).toBe('too-many-cells');
  });
});

describe('ipynbImporterAdapter.import — round-trip', () => {
  it('returns title + notebook + dominantLanguage', () => {
    const outcome = ipynbImporterAdapter.preview(
      loadFixture('hello-python.ipynb')
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const result = ipynbImporterAdapter.import(
      outcome.preview
    ) as IpynbImporterResult;
    expect(result.title).toMatch(/python/i);
    expect(result.notebook.cells.length).toBeGreaterThan(0);
    expect(result.dominantLanguage).toBe('python');
  });
});

describe('mapWarningToTelemetryKind', () => {
  it('maps every ipynb warning to a NOTEBOOK_WARNING_KINDS slot', () => {
    expect(mapWarningToTelemetryKind('ipynb-raw-cell-dropped')).toBe(
      'raw-cell-dropped'
    );
    expect(mapWarningToTelemetryKind('ipynb-rich-output-dropped')).toBe(
      'rich-output-dropped'
    );
    expect(mapWarningToTelemetryKind('ipynb-unknown-language')).toBe(
      'unknown-language'
    );
    expect(mapWarningToTelemetryKind('ipynb-execute-result-stripped')).toBe(
      'execute-result-stripped'
    );
    expect(mapWarningToTelemetryKind('ipynb-magic-command')).toBe(
      'magic-command'
    );
  });

  it('returns null for curl-only warnings (no telemetry bucket)', () => {
    expect(mapWarningToTelemetryKind('curl-basic-auth')).toBeNull();
    expect(mapWarningToTelemetryKind('curl-other-flag')).toBeNull();
  });
});
