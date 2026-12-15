/**
 * Read CHANGELOG entries from the preprocessed data file produced by
 * `npm run sync:content`. The file is committed to the repo, so the build
 * has zero network dependency and works identically on local + CF Pages.
 *
 * To refresh: run `npm run sync:content` (reads from ../lingua sibling).
 */

import data from '../data/changelog.json' with { type: 'json' };
import packageJson from '../../../package.json' with { type: 'json' };
import releaseSnapshot from '../data/latest-release.json' with { type: 'json' };
import { compareStableVersions, parseReleaseSnapshot } from './releaseSnapshot.ts';

export type ChangelogCategory =
  | 'added'
  | 'changed'
  | 'fixed'
  | 'security'
  | 'performance'
  | 'highlights'
  | 'other';

export type ChangelogSection = {
  heading: string;
  items: string[];
};

export type ChangelogEntry = {
  version: string;
  date: string;
  sections: ChangelogSection[];
  raw: string;
};

export interface ParsedChangelogItem {
  leadHtml: string | null;
  detailHtml: string;
  leadText: string;
  summaryText: string;
}

export interface ReleaseHighlight {
  category: ChangelogCategory;
  heading: string;
  lead: string;
  summary: string;
}

export interface ReleaseCounts {
  total: number;
  byCategory: Partial<Record<ChangelogCategory, number>>;
}

const ENTRIES: ChangelogEntry[] = (data as { entries: ChangelogEntry[] }).entries;

/** Repository candidate history, including a version prepared but not published yet. */
export async function loadCandidateChangelog(): Promise<ChangelogEntry[]> {
  return ENTRIES;
}

export function filterChangelogThroughVersion(
  entries: readonly ChangelogEntry[],
  publishedVersion: string
): ChangelogEntry[] {
  return entries.filter(entry => compareStableVersions(entry.version, publishedVersion) <= 0);
}

export async function loadPublishedChangelog(): Promise<ChangelogEntry[]> {
  const publishedVersion = parseReleaseSnapshot(releaseSnapshot, packageJson.version).version;
  return filterChangelogThroughVersion(ENTRIES, publishedVersion);
}

export async function findEntryForVersion(version: string): Promise<ChangelogEntry | null> {
  const stripped = version.replace(/^v/, '');
  const publishedEntries = await loadPublishedChangelog();
  return publishedEntries.find(entry => entry.version === stripped) ?? null;
}

export function excerpt(entry: ChangelogEntry, maxItems = 4): string[] {
  const out: string[] = [];
  for (const section of entry.sections) {
    for (const item of section.items) {
      out.push(item);
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

export function sectionCategory(heading: string): ChangelogCategory {
  const normalized = heading.trim().toLowerCase();
  if (normalized === 'added' || normalized === 'features' || normalized === 'new') return 'added';
  if (normalized === 'changed' || normalized === 'improved') return 'changed';
  if (normalized === 'fixed' || normalized === 'bug fixes') return 'fixed';
  if (normalized === 'security') return 'security';
  if (normalized === 'performance' || normalized === 'perf') return 'performance';
  if (normalized === 'highlights') return 'highlights';
  return 'other';
}

export function releaseSeries(version: string): string {
  const major = version.replace(/^v/, '').split('.')[0] ?? '0';
  return `v${major}.x`;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export function toPlainText(html: string): string {
  return decodeEntities(stripTags(html))
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars - 1);
  const lastSpace = clipped.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(maxChars * 0.55) ? clipped.slice(0, lastSpace) : clipped;
  return `${cut.replace(/[,;:\s]+$/u, '')}…`;
}

function firstSentence(text: string, maxChars = 190): string {
  const match = text.match(/^(.*?[.!?])(?:\s|$)/);
  const sentence = match?.[1] ?? text;
  return clipAtWord(sentence, maxChars);
}

/**
 * Find the first ": " outside inline HTML tags so code spans such as
 * `<code>foo:bar</code>` never split a lead mid-tag.
 */
function findLeadColonIndex(html: string): number {
  let depth = 0;
  let plainLen = 0;
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i];
    if (ch === '<') {
      depth += 1;
      continue;
    }
    if (ch === '>') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    plainLen += 1;
    if (plainLen > 110) return -1;
    if (ch === '.' || ch === '!' || ch === '?') {
      const next = html[i + 1];
      if (!next || next === ' ') return -1;
    }
    if (ch === ':' && html[i + 1] === ' ') {
      return plainLen >= 4 ? i : -1;
    }
  }
  return -1;
}

const STRONG_LEAD_RE = /^<strong>([\s\S]+?)<\/strong>\s*(?:[:—–-]\s*)?([\s\S]*)$/;

export function splitChangelogItem(html: string): ParsedChangelogItem {
  const trimmed = html.trim();
  const strongMatch = trimmed.match(STRONG_LEAD_RE);
  if (strongMatch?.[1]) {
    const leadHtml = strongMatch[1].trim();
    const detailHtml = (strongMatch[2] ?? '').trim();
    const leadText = toPlainText(leadHtml);
    const detailText = toPlainText(detailHtml);
    return {
      leadHtml,
      detailHtml,
      leadText,
      summaryText: detailText ? firstSentence(detailText) : '',
    };
  }

  const colonIndex = findLeadColonIndex(trimmed);
  if (colonIndex > 0) {
    const leadHtml = trimmed.slice(0, colonIndex).trim();
    const detailHtml = trimmed.slice(colonIndex + 2).trim();
    const leadText = toPlainText(leadHtml);
    const detailText = toPlainText(detailHtml);
    if (leadText.length >= 3 && detailText.length >= 12) {
      return {
        leadHtml,
        detailHtml,
        leadText,
        summaryText: firstSentence(detailText),
      };
    }
  }

  const plain = toPlainText(trimmed);
  const sentence = firstSentence(plain, 96);
  const shortLead = sentence.length <= 76 ? sentence.replace(/\.$/, '') : clipAtWord(sentence, 72);
  return {
    leadHtml: null,
    detailHtml: trimmed,
    leadText: shortLead,
    summaryText: plain === sentence ? '' : firstSentence(plain, 190),
  };
}

export function summarizeReleaseCounts(entry: ChangelogEntry): ReleaseCounts {
  const byCategory: Partial<Record<ChangelogCategory, number>> = {};
  let total = 0;
  for (const section of entry.sections) {
    const count = section.items.length;
    if (count === 0) continue;
    const cat = sectionCategory(section.heading);
    byCategory[cat] = (byCategory[cat] ?? 0) + count;
    total += count;
  }
  return { total, byCategory };
}

const HIGHLIGHT_PRIORITY: readonly ChangelogCategory[] = [
  'highlights',
  'added',
  'changed',
  'security',
  'performance',
  'fixed',
  'other',
];

export function extractReleaseHighlights(
  entry: ChangelogEntry,
  maxItems = 6
): ReleaseHighlight[] {
  const orderedSections = [...entry.sections].sort(
    (a, b) =>
      HIGHLIGHT_PRIORITY.indexOf(sectionCategory(a.heading)) -
      HIGHLIGHT_PRIORITY.indexOf(sectionCategory(b.heading))
  );
  const highlights: ReleaseHighlight[] = [];
  for (const section of orderedSections) {
    const category = sectionCategory(section.heading);
    for (const item of section.items) {
      const parsed = splitChangelogItem(item);
      const summary = parsed.summaryText || clipAtWord(toPlainText(item), 190);
      highlights.push({
        category,
        heading: section.heading,
        lead: parsed.leadText,
        summary: summary === parsed.leadText ? '' : summary,
      });
      if (highlights.length >= maxItems) return highlights;
    }
  }
  return highlights;
}
