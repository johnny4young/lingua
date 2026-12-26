/**
 * Build an ASCII kebab-case file stem from a notebook title while
 * preserving Latin base letters (for example, "Análisis de ventas"
 * becomes "analisis-de-ventas").
 */
export function notebookExportFileStem(title: string | undefined): string {
  return (
    (title ?? '')
      .trim()
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
      .replace(/-+$/g, '') || 'notebook'
  );
}
