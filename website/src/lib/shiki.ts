/**
 * Singleton Shiki highlighter for the hero code panel. Markdown code blocks use the
 * same theme through astro.config.mjs.
 *
 * One bundle for all six shipped runners. Token colours are CSS variables, so the
 * Ink and Paper syntax inks in tokens.css follow the site theme. Build time only.
 */

import { createHighlighter, type Highlighter, type ThemeRegistration } from 'shiki';

let promise: Promise<Highlighter> | null = null;

export const HERO_LANGS = ['javascript', 'typescript', 'python', 'ruby', 'go', 'rust'] as const;
export type HeroLang = (typeof HERO_LANGS)[number];

const ink = (name: string) => `var(--shiki-${name})`;

// The app's four syntax inks: keywords, literals, numbers, comments. Names stay text colour.
export const SYNTAX_THEME: ThemeRegistration = {
  name: 'lingua-ink-paper',
  type: 'dark',
  colors: { 'editor.foreground': ink('foreground'), 'editor.background': ink('background') },
  tokenColors: [
    { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: ink('comment'), fontStyle: 'italic' } },
    { scope: ['string', 'string.template', 'punctuation.definition.string'], settings: { foreground: ink('string') } },
    { scope: ['constant.numeric', 'constant.language'], settings: { foreground: ink('number') } },
    {
      scope: ['keyword', 'storage.type', 'storage.modifier', 'keyword.operator.new', 'variable.language.this'],
      settings: { foreground: ink('keyword'), fontStyle: 'italic' },
    },
    { scope: ['keyword.operator', 'punctuation'], settings: { foreground: ink('punctuation'), fontStyle: '' } },
  ],
};

async function getHighlighter(): Promise<Highlighter> {
  if (!promise) {
    promise = createHighlighter({
      themes: [SYNTAX_THEME],
      langs: [...HERO_LANGS],
    });
  }
  return promise;
}

export async function highlight(code: string, lang: HeroLang): Promise<string> {
  const hi = await getHighlighter();
  return hi.codeToHtml(code, {
    lang,
    theme: SYNTAX_THEME,
    transformers: [
      {
        pre(node) {
          // Strip shiki's inline background — we paint our own surface
          const style = node.properties.style;
          if (typeof style === 'string') {
            node.properties.style = style.replace(/background-color:[^;]+;?/g, '');
          }
          node.properties.class = `${node.properties.class ?? ''} hero-code`.trim();
        },
      },
    ],
  });
}
