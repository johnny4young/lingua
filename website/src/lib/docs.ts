import type { CollectionEntry } from 'astro:content';
import { type Locale, localizePath } from '~/lib/i18n';

export const DOC_GROUPS = ['start', 'workspaces', 'guide', 'reference'] as const;
export type DocGroup = (typeof DOC_GROUPS)[number];

export interface DocSearchItem {
  href: string;
  title: string;
  description: string;
  group: DocGroup;
  searchText: string;
}

export function docSlugFor(id: string): string {
  return id.replace(/^(en|es)\//, '');
}

export function docHref(locale: Locale, slug: string): string {
  return localizePath(locale, `/docs/${slug}`);
}

export function sortDocs(entries: ReadonlyArray<CollectionEntry<'docs'>>) {
  return [...entries].sort((a, b) => {
    const groupDiff = DOC_GROUPS.indexOf(a.data.section) - DOC_GROUPS.indexOf(b.data.section);
    if (groupDiff !== 0) return groupDiff;
    return (a.data.order ?? 99) - (b.data.order ?? 99);
  });
}

export function getAdjacentDocs(
  entries: ReadonlyArray<CollectionEntry<'docs'>>,
  activeSlug: string
): {
  prev: CollectionEntry<'docs'> | null;
  next: CollectionEntry<'docs'> | null;
} {
  const sorted = sortDocs(entries);
  const index = sorted.findIndex(entry => docSlugFor(entry.id) === activeSlug);
  if (index === -1) return { prev: null, next: null };
  return {
    prev: index > 0 ? sorted[index - 1]! : null,
    next: index < sorted.length - 1 ? sorted[index + 1]! : null,
  };
}

export function buildDocSearchItems(
  entries: ReadonlyArray<CollectionEntry<'docs'>>,
  locale: Locale
): DocSearchItem[] {
  return sortDocs(entries).map(entry => {
    const slug = docSlugFor(entry.id);
    return {
      href: docHref(locale, slug),
      title: entry.data.title,
      description: entry.data.description,
      group: entry.data.section,
      searchText: [entry.data.title, entry.data.description, ...entry.data.keywords, entry.body ?? '']
        .join(' ')
        .replace(/[`*_#[\](){}<>|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    };
  });
}
