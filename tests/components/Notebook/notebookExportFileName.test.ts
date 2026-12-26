import { describe, expect, it } from 'vitest';
import { notebookExportFileStem } from '../../../src/renderer/components/Notebook/notebookExportFileName';
import { exportNotebookAsIpynb } from '../../../src/renderer/components/Notebook/notebookExportToIpynb';
import { exportNotebookAsLinguanb } from '../../../src/renderer/components/Notebook/notebookExportToLinguanb';
import { exportNotebookAsScript } from '../../../src/renderer/components/Notebook/notebookExportToScript';
import type { NotebookV1 } from '../../../src/shared/notebook';

function makePythonNotebook(title: string): NotebookV1 {
  return {
    version: 1,
    id: 'nb-filename',
    title,
    createdAt: '2026-06-20T00:00:00.000Z',
    cells: [
      {
        kind: 'code',
        id: 'c1',
        language: 'python',
        source: 'print(1)',
        outputs: [],
      },
    ],
  };
}

function exportedFileNames(title: string): {
  ipynb: string;
  script: string;
  linguanb: string;
} {
  const notebook = makePythonNotebook(title);
  const linguanb = exportNotebookAsLinguanb(notebook);
  if (!linguanb.ok) {
    throw new Error('Expected .linguanb export to succeed');
  }
  return {
    ipynb: exportNotebookAsIpynb(notebook).suggestedFileName,
    script: exportNotebookAsScript(notebook).suggestedFileName,
    linguanb: linguanb.suggestedFileName,
  };
}

describe('notebook export filename normalization across all exporters', () => {
  it.each([
    ['Análisis de ventas', 'analisis-de-ventas'],
    ['Consulta rápida', 'consulta-rapida'],
    ['Año 2026: Café & Crème brûlée', 'ano-2026-cafe-creme-brulee'],
    ['Ana\u0301lisis', 'analisis'],
    ['🚀 日本語', 'notebook'],
    ['   ', 'notebook'],
    ['..', 'notebook'],
    ['foo.bar', 'foo-bar'],
    ['CON', 'con-notebook'],
    ['Cón', 'con-notebook'],
    ['PRN', 'prn-notebook'],
    ['AUX', 'aux-notebook'],
    ['NUL', 'nul-notebook'],
    ['COM1', 'com1-notebook'],
    ['LPT9', 'lpt9-notebook'],
    [
      'abcdefghijklmnopqrstuvwxyz-abcdefghijklmnopqrstuvwxyz-abcdefghij extra',
      'abcdefghijklmnopqrstuvwxyz-abcdefghijklmnopqrstuvwxyz-abcdefghij',
    ],
  ])('normalizes %j to %j for .ipynb, script, and .linguanb', (title, stem) => {
    expect(exportedFileNames(title)).toEqual({
      ipynb: `${stem}.ipynb`,
      script: `${stem}.py`,
      linguanb: `${stem}.linguanb`,
    });
  });

  it('strips trailing hyphen when 64-character truncation lands on a separator and handles undefined', () => {
    expect(notebookExportFileStem(undefined)).toBe('notebook');
    expect(notebookExportFileStem('')).toBe('notebook');
    expect(notebookExportFileStem(`${'a'.repeat(63)} b`)).toBe('a'.repeat(63));
  });
});
