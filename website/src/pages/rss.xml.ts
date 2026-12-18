import type { APIRoute } from 'astro';
import { buildRssXml, readRootChangelog } from '~/lib/rss';

export const prerender = true;

export const GET: APIRoute = async () => {
  const markdown = await readRootChangelog();
  const xml = buildRssXml(markdown);
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
    },
  });
};
