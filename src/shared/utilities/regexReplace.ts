/**
 * `regex-replace` adapter.
 *
 * Thin port of the renderer's `applyRegexReplace` helper. Takes a
 * pattern + flags + replacement and runs them against the chained
 * input. Match-count cap mirrors the renderer panel (10 000 matches)
 * so a pathological pipeline doesn't lock the renderer thread.
 */

import type { UtilityAdapter } from './types';

const REGEX_MATCH_LIMIT = 10_000;
const MAX_OUTPUT_CHARS = 10_000_000;

function expandReplacementTemplate(
  template: string,
  match: RegExpExecArray,
  input: string
): string {
  const matched = match[0];
  const offset = match.index;
  const groups = match.groups;
  let out = '';
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]!;
    if (ch !== '$' || i + 1 >= template.length) {
      out += ch;
      continue;
    }
    const next = template[i + 1]!;
    if (next === '$') {
      out += '$';
      i += 1;
    } else if (next === '&') {
      out += matched;
      i += 1;
    } else if (next === '`') {
      out += input.slice(0, offset);
      i += 1;
    } else if (next === "'") {
      out += input.slice(offset + matched.length);
      i += 1;
    } else if (next === '<' && groups) {
      const end = template.indexOf('>', i + 2);
      if (end > i + 2) {
        const name = template.slice(i + 2, end);
        out += groups[name] ?? '';
        i = end;
      } else {
        out += ch;
      }
    } else if (next >= '0' && next <= '9') {
      const two =
        i + 2 < template.length && template[i + 2]! >= '0' && template[i + 2]! <= '9'
          ? Number(template.slice(i + 1, i + 3))
          : 0;
      if (two >= 1 && two < match.length) {
        out += match[two] ?? '';
        i += 2;
      } else {
        const one = Number(next);
        if (one >= 1 && one < match.length) {
          out += match[one] ?? '';
          i += 1;
        } else {
          out += ch;
        }
      }
    } else {
      out += ch;
    }
  }
  return out;
}

export interface RegexReplaceOptions {
  pattern: string;
  flags: string;
  replacement: string;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export const regexReplaceAdapter: UtilityAdapter<RegexReplaceOptions> = {
  id: 'regex-replace',
  titleKey: 'utilityPipeline.adapter.regexReplace.title',
  descriptionKey: 'utilityPipeline.adapter.regexReplace.description',
  inputKind: 'text',
  outputKind: 'text',
  optionsSchema: [
    {
      key: 'pattern',
      type: 'text',
      labelKey: 'utilityPipeline.adapter.regexReplace.options.pattern',
      placeholderKey: 'utilityPipeline.adapter.regexReplace.options.patternPlaceholder',
      defaultValue: '',
    },
    {
      key: 'flags',
      type: 'text',
      labelKey: 'utilityPipeline.adapter.regexReplace.options.flags',
      placeholderKey: 'utilityPipeline.adapter.regexReplace.options.flagsPlaceholder',
      defaultValue: 'g',
    },
    {
      key: 'replacement',
      type: 'text',
      labelKey: 'utilityPipeline.adapter.regexReplace.options.replacement',
      placeholderKey: 'utilityPipeline.adapter.regexReplace.options.replacementPlaceholder',
      defaultValue: '',
    },
  ],
  defaultOptions: () => ({ pattern: '', flags: 'g', replacement: '' }),
  parseOptions: (raw): RegexReplaceOptions | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (!isString(record.pattern)) return null;
    if (!isString(record.flags)) return null;
    if (!isString(record.replacement)) return null;
    return {
      pattern: record.pattern,
      flags: record.flags,
      replacement: record.replacement,
    };
  },
  run: async (input, options) => {
    if (options.pattern.length === 0) {
      return { ok: true, value: input };
    }
    let regex: RegExp;
    try {
      regex = new RegExp(options.pattern, options.flags);
    } catch (err) {
      return {
        ok: false,
        reason: 'invalid-options',
        detail: err instanceof Error ? err.message : 'invalid pattern or flags',
      };
    }
    try {
      const chunks: string[] = [];
      let totalChars = 0;
      const appendChunk = (chunk: string): boolean => {
        totalChars += chunk.length;
        if (totalChars > MAX_OUTPUT_CHARS) return false;
        chunks.push(chunk);
        return true;
      };

      if (!regex.global) {
        const match = regex.exec(input);
        if (!match) return { ok: true, value: input };
        const replaced = expandReplacementTemplate(options.replacement, match, input);
        if (
          !appendChunk(input.slice(0, match.index)) ||
          !appendChunk(replaced) ||
          !appendChunk(input.slice(match.index + match[0].length))
        ) {
          return {
            ok: false,
            reason: 'execution-error',
            detail: `Replacement output exceeded ${MAX_OUTPUT_CHARS.toLocaleString()} character cap`,
          };
        }
        return { ok: true, value: chunks.join('') };
      }

      let count = 0;
      let lastIndex = 0;
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(input)) !== null) {
        count += 1;
        if (count > REGEX_MATCH_LIMIT) {
          return {
            ok: false,
            reason: 'execution-error',
            detail: `Match count exceeded ${REGEX_MATCH_LIMIT.toLocaleString()} cap`,
          };
        }
        const replaced = expandReplacementTemplate(options.replacement, match, input);
        if (!appendChunk(input.slice(lastIndex, match.index)) || !appendChunk(replaced)) {
          return {
            ok: false,
            reason: 'execution-error',
            detail: `Replacement output exceeded ${MAX_OUTPUT_CHARS.toLocaleString()} character cap`,
          };
        }
        lastIndex = match.index + match[0].length;
        if (match[0].length === 0) {
          if (regex.lastIndex >= input.length) break;
          regex.lastIndex += regex.unicode ? Array.from(input.slice(regex.lastIndex))[0]!.length : 1;
        }
      }
      if (!appendChunk(input.slice(lastIndex))) {
        return {
          ok: false,
          reason: 'execution-error',
          detail: `Replacement output exceeded ${MAX_OUTPUT_CHARS.toLocaleString()} character cap`,
        };
      }
      return { ok: true, value: chunks.join('') };
    } catch (err) {
      return {
        ok: false,
        reason: 'execution-error',
        detail: err instanceof Error ? err.message : 'regex execution failed',
      };
    }
  },
};
