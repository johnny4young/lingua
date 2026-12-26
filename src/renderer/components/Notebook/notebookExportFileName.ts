const WINDOWS_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * Build an ASCII kebab-case file stem from a notebook title while
 * preserving Latin base letters (for example, "Análisis de ventas"
 * becomes "analisis-de-ventas").
 */
export function notebookExportFileStem(title: string | undefined): string {
  const stem =
    (title ?? '')
      .trim()
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
      .replace(/-+$/g, '') || 'notebook';
  return WINDOWS_RESERVED_STEM_RE.test(stem) ? `${stem}-notebook` : stem;
}
