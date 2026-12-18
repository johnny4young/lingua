import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { SITE } from './site.ts';

export interface RssReleaseItem {
  version: string;
  date: string;
  pubDate: string;
  title: string;
  link: string;
  descriptionHtml: string;
}

export interface BuildRssOptions {
  siteUrl?: string;
  feedPath?: string;
  channelPath?: string;
  title?: string;
  description?: string;
  language?: string;
}

const ANY_H2_RE = /^##\s+(.*)$/u;
const RELEASE_HEADING_RE = /^##\s+\[([^\]]+)\](?:\s*[—–-]\s*(.+?))?\s*$/u;
const SECTION_HEADING_RE = /^###\s+(.+?)\s*$/u;
const BULLET_RE = /^[-*]\s+(.*)$/u;
const INDENTED_BULLET_RE = /^\s+[-*]\s+(.*)$/u;
const REF_LINK_DEF_RE = /^\[[^\]]+\]:\s+\S+/u;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

export function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

export function formatRfc822Date(isoDate: string): string {
  const match = isoDate.trim().match(ISO_DATE_RE);
  if (!match) {
    throw new Error(`Invalid changelog date "${isoDate}": expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${isoDate}" in CHANGELOG.md`);
  }
  return parsed.toUTCString();
}

function renderInlineHtml(text: string): string {
  const codeTokens: string[] = [];
  let escaped = escapeXml(text);

  // Stash inline code spans first so markdown delimiters inside code stay literal.
  escaped = escaped.replace(/`([^`]+)`/gu, (_match, code: string) => {
    const token = `\u0000CODE_${codeTokens.length}\u0000`;
    codeTokens.push(`<code>${code}</code>`);
    return token;
  });

  escaped = escaped.replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>');
  escaped = escaped.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu,
    '<a href="$2">$1</a>'
  );

  return escaped.replace(/\u0000CODE_(\d+)\u0000/gu, (_match, index: string) => {
    return codeTokens[Number(index)] ?? '';
  });
}

interface DraftRelease {
  version: string;
  date: string;
  sections: Array<{ heading: string; items: string[] }>;
  looseLines: string[];
}

function finalizeDraft(draft: DraftRelease, siteUrl: string, channelPath: string): RssReleaseItem {
  const baseUrl = siteUrl.replace(/\/+$/u, '');
  const normalizedChannel = channelPath.startsWith('/') ? channelPath : `/${channelPath}`;
  const link = `${baseUrl}${normalizedChannel}#v${draft.version}`;

  const sectionHtml = draft.sections
    .filter(section => section.items.length > 0)
    .map(
      section =>
        `<h3>${escapeXml(section.heading)}</h3><ul>${section.items
          .map(item => `<li>${renderInlineHtml(item)}</li>`)
          .join('')}</ul>`
    )
    .join('');

  const looseHtml =
    draft.looseLines.length > 0
      ? draft.looseLines.map(line => `<p>${renderInlineHtml(line)}</p>`).join('')
      : '';

  return {
    version: draft.version,
    date: draft.date,
    pubDate: formatRfc822Date(draft.date),
    title: `${SITE.name} v${draft.version}`,
    link,
    descriptionHtml: `${looseHtml}${sectionHtml}` || `<p>Release v${escapeXml(draft.version)}.</p>`,
  };
}

export function parseChangelogForRss(
  markdown: string,
  siteUrl: string = SITE.url,
  channelPath = '/changelog'
): RssReleaseItem[] {
  const lines = markdown.split(/\r?\n/u);
  const items: RssReleaseItem[] = [];
  let current: DraftRelease | null = null;
  let currentSection: { heading: string; items: string[] } | null = null;

  for (const line of lines) {
    if (ANY_H2_RE.test(line)) {
      if (current) {
        items.push(finalizeDraft(current, siteUrl, channelPath));
      }
      current = null;
      currentSection = null;

      const headingMatch = line.match(RELEASE_HEADING_RE);
      if (!headingMatch) continue;

      const rawVersion = headingMatch[1]?.trim() ?? '';
      const rawDate = (headingMatch[2] ?? '').replace(/\s*\[YANKED\]\s*$/iu, '').trim();
      if (!rawVersion || rawVersion.toLowerCase() === 'unreleased' || !rawDate) {
        continue;
      }
      // Fail closed on malformed release dates instead of silently dropping or merging.
      formatRfc822Date(rawDate);
      current = {
        version: rawVersion.replace(/^v/iu, ''),
        date: rawDate,
        sections: [],
        looseLines: [],
      };
      continue;
    }

    if (!current) continue;

    if (REF_LINK_DEF_RE.test(line.trim())) continue;

    const sectionMatch = line.match(SECTION_HEADING_RE);
    if (sectionMatch?.[1]) {
      currentSection = { heading: sectionMatch[1], items: [] };
      current.sections.push(currentSection);
      continue;
    }

    const bulletMatch = line.match(BULLET_RE);
    if (bulletMatch?.[1] !== undefined) {
      if (!currentSection) {
        currentSection = { heading: 'Changes', items: [] };
        current.sections.push(currentSection);
      }
      currentSection.items.push(bulletMatch[1].trim());
      continue;
    }

    const indentedBulletMatch = line.match(INDENTED_BULLET_RE);
    if (indentedBulletMatch?.[1] !== undefined) {
      if (!currentSection) {
        currentSection = { heading: 'Changes', items: [] };
        current.sections.push(currentSection);
      }
      currentSection.items.push(indentedBulletMatch[1].trim());
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length > 0) {
      if (/^\s+/u.test(line) && currentSection && currentSection.items.length > 0) {
        currentSection.items[currentSection.items.length - 1] += ` ${trimmed}`;
      } else {
        current.looseLines.push(trimmed);
      }
    }
  }

  if (current) {
    items.push(finalizeDraft(current, siteUrl, channelPath));
  }

  return items;
}

export function buildRssXml(markdown: string, options: BuildRssOptions = {}): string {
  const siteUrl = (options.siteUrl ?? SITE.url).replace(/\/+$/u, '');
  const feedPath = options.feedPath ?? '/rss.xml';
  const channelPath = options.channelPath ?? '/changelog';
  const title = options.title ?? `${SITE.name} Releases`;
  const description = options.description ?? 'Release notes and notable changes for Lingua.';
  const language = options.language ?? 'en';

  const items = parseChangelogForRss(markdown, siteUrl, channelPath);
  if (items.length === 0) {
    throw new Error('Cannot generate RSS feed: CHANGELOG.md parsed to zero releases.');
  }

  const normalizedFeedPath = feedPath.startsWith('/') ? feedPath : `/${feedPath}`;
  const normalizedChannelPath = channelPath.startsWith('/') ? channelPath : `/${channelPath}`;
  const selfUrl = `${siteUrl}${normalizedFeedPath}`;
  const channelUrl = `${siteUrl}${normalizedChannelPath}`;
  const lastBuildDate = items[0]!.pubDate;

  const renderedItems = items
    .map(
      item => `    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.link)}</link>
      <guid isPermaLink="true">${escapeXml(item.link)}</guid>
      <pubDate>${escapeXml(item.pubDate)}</pubDate>
      <description>${escapeXml(item.descriptionHtml)}</description>
    </item>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(channelUrl)}</link>
    <description>${escapeXml(description)}</description>
    <language>${escapeXml(language)}</language>
    <lastBuildDate>${escapeXml(lastBuildDate)}</lastBuildDate>
    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml" />
${renderedItems}
  </channel>
</rss>
`;
}

export async function readRootChangelog(websiteRoot = process.cwd()): Promise<string> {
  const candidates = [
    resolve(websiteRoot, '../CHANGELOG.md'),
    resolve(websiteRoot, 'CHANGELOG.md'),
  ];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  throw new Error(`CHANGELOG.md not found from ${websiteRoot}`);
}
