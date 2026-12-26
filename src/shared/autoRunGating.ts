/**
 * Auto-run completion gate.
 *
 * Renderer hooks call `isLikelyComplete(language, code)` before
 * dispatching an auto-run. If `ready === false`, the hook short-
 * circuits: no runner spawn, no iframe srcdoc reassignment, no
 * console pollution from transient `SyntaxError: Unexpected end of
 * input` lines fired on every debounce while the user is still mid-edit.
 *
 * Posture:
 *
 *   - Pure module. No DOM, no Monaco, no `import 'monaco-editor'`.
 *     Vitest-safe under the `node` environment so the bench fixture
 *     can hammer it in a tight loop.
 *   - Heuristic, not parser-precise. The gate's job is to skip the
 *     obvious incomplete shapes (open brackets, trailing keywords,
 *     trailing operators) — not to be a full JS parser. False
 *     positives are tolerable; false negatives (gating valid code)
 *     are the real risk and the test suite pins them.
 *   - JS / TS only this change. Other languages return `ready: true`
 *     so existing auto-run flows (Python validate, Go validate,
 *     etc.) stay untouched.
 *   - Comments stripped before the trailing-token sweep so a
 *     `// TODO`-suffix line never reads as incomplete.
 *
 * Bracket / quote scanning walks the source once, character by
 * character, tracking whether we're inside a single-line comment, a
 * block comment, a single-quoted string, a double-quoted string, or
 * a template literal (with `${ … }` re-entering the JS context).
 * That single pass is what powers both the bracket-balance check and
 * the trailing-token sweep (the trailing token is the last non-
 * comment, non-whitespace token by source order).
 */

import { isJavaScriptFamily } from './languageFamilies';

export type AutoRunGateReason = 'empty' | 'incomplete' | 'ok';

export interface AutoRunGateResult {
  ready: boolean;
  reason: AutoRunGateReason;
}

export interface AutoRunGateOptions {
  /** Allow JSX syntax in `browser-preview` live refresh without ungating plain JS. */
  allowJsx?: boolean;
  /** Tab carries an explicit `.jsx` or `.tsx` extension. */
  isJsxFile?: boolean;
}

const JSX_STRIPPED_SYNTAX_RE = /<\/[A-Za-z_$]|\/>|<\/?>/;

/**
 * The shape of a `Language` value we care about. Stays string-typed
 * so this module never depends on the renderer's `LANGUAGE_PACKS`
 * registry — keeps the bundle clean for tests + the future
 * standalone bench fixture. `isJavaScriptFamily` is the same shared,
 * registry-free predicate, so the import does not break that contract.
 */
type GatedLanguage = 'javascript' | 'typescript';

function isGatedLanguage(language: string): language is GatedLanguage {
  return isJavaScriptFamily(language);
}

/**
 * Tokens that, if the LAST non-whitespace, non-comment token on the
 * buffer, almost certainly mean the user is still typing. Trailing
 * operators (`+`, `=`, `&&`, ...) and trailing keywords (`const`,
 * `function`, `=>`, ...). A trailing `;` or `}` or identifier reads
 * as complete; the gate clears.
 */
const TRAILING_INCOMPLETE_OPERATORS = new Set([
  '+',
  '-',
  '*',
  '/',
  '=',
  ',',
  '.',
  '?',
  ':',
  '&&',
  '||',
  '??',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '>',
  '<=',
  '>=',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>=',
  '&&=',
  '||=',
  '??=',
  '=>',
]);

const TRAILING_INCOMPLETE_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'try',
  'catch',
  'finally',
  'async',
  'await',
  'typeof',
  'new',
  'throw',
  'import',
  'export',
  'from',
  'as',
  'in',
  'of',
  'instanceof',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'typeof',
  'void',
  'await',
  'yield',
  'else',
  'do',
  'in',
  'of',
  'instanceof',
  'new',
  'default',
]);

const PAREN_EXPR = 0;
const PAREN_CONTROL_FLOW = 1;
const PAREN_FUNC_EXPR = 2;

const BRACE_BLOCK = 0;
const BRACE_EXPR = 1;
const BRACE_ARROW = 2;

interface TokenSlice {
  token: string;
  start: number;
  end: number;
  hadNewline: boolean;
}

interface ScannerCloserState {
  lastClosedParenPos: number;
  lastClosedParenKind: number;
  lastClosedBracePos: number;
  lastClosedBraceKind: number;
}

function strippedCharCodeAt(out: string, source: string, copyStart: number, idx: number): number {
  return idx < copyStart ? out.charCodeAt(idx) : source.charCodeAt(idx);
}

function strippedSlice(
  out: string,
  source: string,
  copyStart: number,
  start: number,
  end: number
): string {
  if (end <= copyStart) return out.slice(start, end);
  if (start >= copyStart) return source.slice(start, end);
  return out.slice(start, copyStart) + source.slice(copyStart, end);
}

function readTokenBefore(
  out: string,
  source: string,
  copyStart: number,
  endExclusive: number
): TokenSlice {
  let end = endExclusive;
  let hadNewline = false;
  while (end > 0) {
    const code = strippedCharCodeAt(out, source, copyStart, end - 1);
    if (!isWhitespaceCode(code)) break;
    if (code === 10 || code === 13) hadNewline = true;
    end--;
  }
  if (end === 0) return { token: '', start: 0, end: 0, hadNewline };

  const lastCode = strippedCharCodeAt(out, source, copyStart, end - 1);
  if (isIdentifierCode(lastCode)) {
    let start = end - 1;
    while (start > 0 && isIdentifierCode(strippedCharCodeAt(out, source, copyStart, start - 1))) {
      start--;
    }
    return { token: strippedSlice(out, source, copyStart, start, end), start, end, hadNewline };
  }
  if (isNonOperatorDelimiterCode(lastCode)) {
    return {
      token: strippedSlice(out, source, copyStart, end - 1, end),
      start: end - 1,
      end,
      hadNewline,
    };
  }
  let start = end - 1;
  while (start > 0 && end - start < 4) {
    const prevCode = strippedCharCodeAt(out, source, copyStart, start - 1);
    if (
      isWhitespaceCode(prevCode) ||
      isIdentifierCode(prevCode) ||
      isNonOperatorDelimiterCode(prevCode)
    ) {
      break;
    }
    start--;
  }
  return { token: strippedSlice(out, source, copyStart, start, end), start, end, hadNewline };
}

function isMemberAccessBefore(
  out: string,
  source: string,
  copyStart: number,
  tokenStart: number
): boolean {
  const prev = readTokenBefore(out, source, copyStart, tokenStart);
  return prev.token === '.' || prev.token === '?.';
}

function canPrecedeExpression(
  out: string,
  source: string,
  copyStart: number,
  endExclusive: number,
  closers: ScannerCloserState
): boolean {
  const tok = readTokenBefore(out, source, copyStart, endExclusive);
  const token = tok.token;
  if (token === '') return true;
  if (token === '(' || token === '[' || token === '{' || token === ';') return true;
  if (token === ')') {
    return (
      tok.start === closers.lastClosedParenPos &&
      closers.lastClosedParenKind === PAREN_CONTROL_FLOW
    );
  }
  if (token === '}') {
    if (tok.start !== closers.lastClosedBracePos) return false;
    if (closers.lastClosedBraceKind === BRACE_BLOCK) return true;
    if (closers.lastClosedBraceKind === BRACE_ARROW) return tok.hadNewline;
    return false;
  }
  if (token === '.' || token === '?.') return false;
  if (token.endsWith('~')) return true;
  if (token.endsWith('!')) {
    let bangStart = tok.end - 1;
    while (
      bangStart > tok.start &&
      strippedCharCodeAt(out, source, copyStart, bangStart - 1) === 33
    ) {
      bangStart--;
    }
    // Attached binary/prefix operator before `!` (e.g. `a&&!/re/`).
    if (bangStart > tok.start) return true;
    // TypeScript forbids a line terminator before postfix `!`.
    const beforeBang = readTokenBefore(out, source, copyStart, bangStart);
    if (beforeBang.hadNewline) return true;
    return canPrecedeExpression(out, source, copyStart, bangStart, closers);
  }
  if (REGEX_PREFIX_KEYWORDS.has(token)) {
    return !isMemberAccessBefore(out, source, copyStart, tok.start);
  }
  return TRAILING_INCOMPLETE_OPERATORS.has(token);
}

function isExprPrefixBeforeKeyword(
  out: string,
  source: string,
  copyStart: number,
  keywordStart: number,
  closers: ScannerCloserState
): boolean {
  const prev = readTokenBefore(out, source, copyStart, keywordStart);
  const t = prev.token;
  if (
    t === '' ||
    t === ';' ||
    t === '{' ||
    t === '}' ||
    t === ')' ||
    t === 'export' ||
    t === 'default' ||
    t === 'else' ||
    t === 'do'
  ) {
    return false;
  }
  if (t === 'async' && !isMemberAccessBefore(out, source, copyStart, prev.start)) {
    return isExprPrefixBeforeKeyword(out, source, copyStart, prev.start, closers);
  }
  return canPrecedeExpression(out, source, copyStart, keywordStart, closers);
}

function classifyOpenParen(
  out: string,
  source: string,
  copyStart: number,
  parenPos: number,
  closers: ScannerCloserState
): number {
  const tok = readTokenBefore(out, source, copyStart, parenPos);
  const t = tok.token;
  if (
    (t === 'if' || t === 'while' || t === 'for' || t === 'with') &&
    !isMemberAccessBefore(out, source, copyStart, tok.start)
  ) {
    return PAREN_CONTROL_FLOW;
  }
  if (t === 'await' && !isMemberAccessBefore(out, source, copyStart, tok.start)) {
    const prev = readTokenBefore(out, source, copyStart, tok.start);
    if (prev.token === 'for' && !isMemberAccessBefore(out, source, copyStart, prev.start)) {
      return PAREN_CONTROL_FLOW;
    }
  }
  if (t === 'function' && !isMemberAccessBefore(out, source, copyStart, tok.start)) {
    return isExprPrefixBeforeKeyword(out, source, copyStart, tok.start, closers)
      ? PAREN_FUNC_EXPR
      : PAREN_EXPR;
  }
  if (t === '*') {
    const prev = readTokenBefore(out, source, copyStart, tok.start);
    if (prev.token === 'function' && !isMemberAccessBefore(out, source, copyStart, prev.start)) {
      return isExprPrefixBeforeKeyword(out, source, copyStart, prev.start, closers)
        ? PAREN_FUNC_EXPR
        : PAREN_EXPR;
    }
  } else if (t !== '' && isIdentifierCode(t.charCodeAt(0))) {
    const prev = readTokenBefore(out, source, copyStart, tok.start);
    if (prev.token === 'function' && !isMemberAccessBefore(out, source, copyStart, prev.start)) {
      return isExprPrefixBeforeKeyword(out, source, copyStart, prev.start, closers)
        ? PAREN_FUNC_EXPR
        : PAREN_EXPR;
    }
    if (prev.token === '*') {
      const beforeStar = readTokenBefore(out, source, copyStart, prev.start);
      if (
        beforeStar.token === 'function' &&
        !isMemberAccessBefore(out, source, copyStart, beforeStar.start)
      ) {
        return isExprPrefixBeforeKeyword(out, source, copyStart, beforeStar.start, closers)
          ? PAREN_FUNC_EXPR
          : PAREN_EXPR;
      }
    }
  }
  return PAREN_EXPR;
}

function classifyOpenBrace(
  out: string,
  source: string,
  copyStart: number,
  bracePos: number,
  closers: ScannerCloserState
): number {
  const tok = readTokenBefore(out, source, copyStart, bracePos);
  const t = tok.token;
  if (t === '=>') return BRACE_ARROW;
  if (t === ')') {
    return tok.start === closers.lastClosedParenPos &&
      closers.lastClosedParenKind === PAREN_FUNC_EXPR
      ? BRACE_EXPR
      : BRACE_BLOCK;
  }
  if (t === '' || t === ';' || t === '{' || t === '}') return BRACE_BLOCK;
  if (
    (t === 'else' || t === 'do' || t === 'try' || t === 'finally') &&
    !isMemberAccessBefore(out, source, copyStart, tok.start)
  ) {
    return BRACE_BLOCK;
  }
  if (t === 'class' && !isMemberAccessBefore(out, source, copyStart, tok.start)) {
    return isExprPrefixBeforeKeyword(out, source, copyStart, tok.start, closers)
      ? BRACE_EXPR
      : BRACE_BLOCK;
  }
  if (canPrecedeExpression(out, source, copyStart, bracePos, closers)) {
    return BRACE_EXPR;
  }
  return BRACE_BLOCK;
}

function consumeRegexLiteral(
  source: string,
  start: number
): { masked: string; nextIndex: number; closed: boolean } {
  const len = source.length;
  let i = start + 1;
  let inCharacterClass = false;

  while (i < len) {
    const code = source.charCodeAt(i);

    if (code === 10 || code === 13) {
      i++;
      return {
        masked: '/' + ' '.repeat(i - start - 2) + (code === 10 ? '\n' : '\r'),
        nextIndex: i,
        closed: false,
      };
    }

    if (code === 92 && i + 1 < len) {
      i += 2;
      continue;
    }

    if (code === 91) {
      inCharacterClass = true;
      i++;
      continue;
    }

    if (code === 93) {
      inCharacterClass = false;
      i++;
      continue;
    }

    if (code === 47 && !inCharacterClass) {
      i++;
      while (i < len && isIdentifierCode(source.charCodeAt(i))) {
        i++;
      }
      // Mask closed regex literals with quote delimiters of the same length so
      // their closing `/` never reads as a trailing division operator or `/>`.
      const totalLen = i - start;
      const closedMask = totalLen >= 2 ? `'${' '.repeat(totalLen - 2)}'` : "'";
      return { masked: closedMask, nextIndex: i, closed: true };
    }

    i++;
  }

  return { masked: '/' + ' '.repeat(i - start - 1), nextIndex: i, closed: false };
}

interface StripResult {
  /** Source with comments collapsed to spaces (preserves offsets). */
  stripped: string;
  /** Final unbalanced-state of any structural scan. */
  unbalanced: boolean;
  /** True if any open `${` is still waiting for its closing `}`. */
  openTemplatePlaceholder: boolean;
  /** True if any open quote is still hanging. */
  openQuote: boolean;
  /** True if a block comment is still open. */
  openBlockComment: boolean;
}

type JsxFrame =
  | { kind: 'tag'; tagName: string; angleDepth: number }
  | { kind: 'text'; tagName: string }
  | { kind: 'expr'; targetBraceDepth: number };

const JSX_CLOSING_TAG_RE = /<\/(?:[A-Za-z_$][\w$.:-]*)?\s*>/y;

function isJsxTagStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isJsxTagNameCode(code: number): boolean {
  return isIdentifierCode(code) || code === 46 || code === 58 || code === 45;
}

function readJsxTagName(source: string, ltIndex: number): string | null {
  const len = source.length;
  if (ltIndex + 1 >= len) return null;
  const next = source.charCodeAt(ltIndex + 1);
  if (next === 62) return ''; // '>'
  if (!isJsxTagStartCode(next)) return null;
  let end = ltIndex + 2;
  while (end < len && isJsxTagNameCode(source.charCodeAt(end))) {
    end++;
  }
  if (end === len) return source.slice(ltIndex + 1, end);
  const after = source.charCodeAt(end);
  if (
    isWhitespaceCode(after) ||
    after === 62 || // '>'
    after === 47 || // '/'
    after === 60 // '<' (generic JSX component `<List<T>>`)
  ) {
    return source.slice(ltIndex + 1, end);
  }
  return null;
}

function skipClosedLineString(source: string, start: number, quoteCode: number): number {
  const len = source.length;
  let j = start + 1;
  while (j < len) {
    const ch = source.charCodeAt(j);
    if (ch === 92 && j + 1 < len) {
      j += 2;
      continue;
    }
    if (ch === 10 || ch === 13) return -1;
    if (ch === quoteCode) return j + 1;
    j++;
  }
  return -1;
}

function skipClosedLineRegex(source: string, start: number): number {
  const len = source.length;
  let j = start + 1;
  let inClass = false;
  while (j < len) {
    const ch = source.charCodeAt(j);
    if (ch === 92 && j + 1 < len) {
      j += 2;
      continue;
    }
    if (ch === 10 || ch === 13) return -1;
    if (ch === 91) {
      inClass = true;
      j++;
      continue;
    }
    if (ch === 93) {
      inClass = false;
      j++;
      continue;
    }
    if (ch === 47 && !inClass) {
      j++;
      while (j < len && isIdentifierCode(source.charCodeAt(j))) j++;
      return j;
    }
    j++;
  }
  return -1;
}

function skipClosedTemplate(source: string, start: number): number {
  const len = source.length;
  let j = start + 1;
  while (j < len) {
    const ch = source.charCodeAt(j);
    if (ch === 92 && j + 1 < len) {
      j += 2;
      continue;
    }
    if (ch === 96) return j + 1;
    if (ch === 36 && j + 1 < len && source.charCodeAt(j + 1) === 123) {
      j += 2;
      let depth = 1;
      while (j < len && depth > 0) {
        const inner = source.charCodeAt(j);
        if (inner === 39 || inner === 34) {
          const next = skipClosedLineString(source, j, inner);
          j = next !== -1 ? next : j + 1;
          continue;
        }
        if (inner === 96) {
          const next = skipClosedTemplate(source, j);
          if (next === -1) return -1;
          j = next;
          continue;
        }
        if (inner === 47 && j + 1 < len) {
          const after = source.charCodeAt(j + 1);
          if (after === 47) {
            const nl = source.indexOf('\n', j + 2);
            j = nl === -1 ? len : nl + 1;
            continue;
          }
          if (after === 42) {
            const end = source.indexOf('*/', j + 2);
            if (end === -1) return -1;
            j = end + 2;
            continue;
          }
        }
        if (inner === 123) depth++;
        else if (inner === 125) depth--;
        j++;
      }
      if (depth !== 0) return -1;
      continue;
    }
    j++;
  }
  return -1;
}

function isRegexPrecursorPunct(code: number): boolean {
  return (
    code === 61 || // =
    code === 40 || // (
    code === 91 || // [
    code === 44 || // ,
    code === 58 || // :
    code === 63 || // ?
    code === 59 || // ;
    code === 33 || // !
    code === 126 // ~
  );
}

/**
 * Look ahead for a real JSX closing tag matching `tagName`, skipping JS
 * strings, templates, comments, and `{ ... }` expressions so TS casts/generics
 * like `<string>x; const s = "</string>"` or `<T>(x: T) => x; // </T>` do not
 * falsely enter JSX text mode.
 */
function hasMatchingClosingTag(source: string, fromIndex: number, tagName: string): boolean {
  const needle = `</${tagName}`;
  if (source.indexOf(needle, fromIndex) === -1) return false;

  const len = source.length;
  let j = fromIndex;
  let exprBraceDepth = 0;

  while (j < len) {
    const ch = source.charCodeAt(j);

    if (exprBraceDepth > 0) {
      if (ch === 39 || ch === 34) {
        const next = skipClosedLineString(source, j, ch);
        j = next !== -1 ? next : j + 1;
        continue;
      }
      if (ch === 96) {
        const next = skipClosedTemplate(source, j);
        if (next === -1) return false;
        j = next;
        continue;
      }
      if (ch === 47 && j + 1 < len) {
        const after = source.charCodeAt(j + 1);
        if (after === 47) {
          const nl = source.indexOf('\n', j + 2);
          j = nl === -1 ? len : nl + 1;
          continue;
        }
        if (after === 42) {
          const end = source.indexOf('*/', j + 2);
          if (end === -1) return false;
          j = end + 2;
          continue;
        }
      }
      if (ch === 123) exprBraceDepth++;
      else if (ch === 125) exprBraceDepth--;
      j++;
      continue;
    }

    if (ch === 123) {
      exprBraceDepth++;
      j++;
      continue;
    }

    if (ch === 60 && j + 1 < len && source.charCodeAt(j + 1) === 47) {
      if (source.startsWith(tagName, j + 2)) {
        let k = j + 2 + tagName.length;
        while (k < len && isWhitespaceCode(source.charCodeAt(k))) k++;
        if (k < len && source.charCodeAt(k) === 62) return true;
      }
      j += 2;
      continue;
    }

    if (ch === 47 && j + 1 < len) {
      const after = source.charCodeAt(j + 1);
      // Skip JS line comments, but preserve URL schemes like `https://...` in JSX text.
      if (after === 47 && (j === 0 || source.charCodeAt(j - 1) !== 58)) {
        const nl = source.indexOf('\n', j + 2);
        j = nl === -1 ? len : nl + 1;
        continue;
      }
      if (after === 42) {
        const end = source.indexOf('*/', j + 2);
        if (end !== -1) {
          j = end + 2;
          continue;
        }
      }
      if (after !== 47 && after !== 42 && j > fromIndex) {
        let prevIdx = j - 1;
        while (prevIdx >= fromIndex && isWhitespaceCode(source.charCodeAt(prevIdx))) prevIdx--;
        if (prevIdx >= fromIndex && isRegexPrecursorPunct(source.charCodeAt(prevIdx))) {
          const next = skipClosedLineRegex(source, j);
          if (next !== -1) {
            j = next;
            continue;
          }
        }
      }
    }

    // Skip closed JS strings on the same line, preserving apostrophes / units (`Don't`, `5"`).
    if ((ch === 39 || ch === 34) && (j === 0 || !isIdentifierCode(source.charCodeAt(j - 1)))) {
      const next = skipClosedLineString(source, j, ch);
      if (next !== -1) {
        j = next;
        continue;
      }
    }

    if (ch === 96) {
      const next = skipClosedTemplate(source, j);
      if (next !== -1) {
        j = next;
        continue;
      }
    }

    j++;
  }

  return false;
}

/**
 * Single-pass scanner: collapse comments and raw string/template
 * text to spaces, count bracket depth, track unterminated string /
 * template / comment states. Delimiters stay in place, but content
 * is masked so the auto-pair sweep never treats a `)` inside a
 * string as a JavaScript close-paren.
 */
function scanSource(source: string, allowJsx = false): StripResult {
  let bracketDepth = 0; // ()
  let squareDepth = 0; // []
  let braceDepth = 0; // {}
  let inBlockComment = false;
  let unterminatedQuote = false;
  let unterminatedRegex = false;
  // Template literal context. `templateStack[i] = true` while the
  // outer template is in raw mode (between `${`s); a `${` push flips
  // to JS mode (false) until the matching `}` pops back.
  const templateStack: boolean[] = [];
  // per-placeholder snapshot of `braceDepth` at the
  // moment `${` opens its JS context. Pop back to raw template only
  // when a `}` returns the counter to this saved value; otherwise
  // the `}` closes a NESTED object literal / destructuring / arrow
  // body inside the placeholder.
  const placeholderTargetDepth: number[] = [];
  const parenStack: number[] = [];
  const braceStack: number[] = [];
  const closers: ScannerCloserState = {
    lastClosedParenPos: -1,
    lastClosedParenKind: PAREN_EXPR,
    lastClosedBracePos: -1,
    lastClosedBraceKind: BRACE_BLOCK,
  };
  // Lightweight JSX tag/text/expression stack (used only when `allowJsx` is true)
  // so JSX text with `'`, `"`, `/`, `//`, `/*` never opens JS strings/comments/regexes
  // while JS mode outside JSX text still enforces exact quote/comment rules.
  const jsxStack: JsxFrame[] | null = allowJsx ? [] : null;
  let i = 0;
  const len = source.length;
  // Output buffer built from verbatim slices + masked spans; invariant: `out.length === copyStart`.
  let out = '';
  let copyStart = 0;

  while (i < len) {
    // Template-literal raw context: inside the back-ticked body.
    if (templateStack.length > 0 && templateStack[templateStack.length - 1]) {
      let runStart = i;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === 96) {
          out += ' '.repeat(i - runStart) + '`';
          templateStack.pop();
          i++;
          copyStart = i;
          runStart = i;
          break;
        }
        if (ch === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
          out += ' '.repeat(i - runStart) + '${';
          templateStack[templateStack.length - 1] = false;
          braceDepth++;
          placeholderTargetDepth.push(braceDepth);
          i += 2;
          copyStart = i;
          runStart = i;
          break;
        }
        if (ch === 10) {
          out += ' '.repeat(i - runStart) + '\n';
          i++;
          runStart = i;
          continue;
        }
        i++;
      }
      if (runStart < i) {
        out += ' '.repeat(i - runStart);
        copyStart = i;
      }
      continue;
    }

    const jsxTop =
      jsxStack !== null && jsxStack.length > 0 ? jsxStack[jsxStack.length - 1] : undefined;

    // JSX text context: treat quotes, slashes, comments, and parens as plain text.
    if (jsxTop !== undefined && jsxTop.kind === 'text') {
      if (i > copyStart) {
        out += source.slice(copyStart, i);
        copyStart = i;
      }
      let runStart = i;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 123) {
          out += ' '.repeat(i - runStart) + '{';
          braceDepth++;
          jsxStack!.push({ kind: 'expr', targetBraceDepth: braceDepth });
          i++;
          copyStart = i;
          runStart = i;
          break;
        }
        if (ch === 125) {
          out += ' '.repeat(i - runStart) + '}';
          braceDepth--;
          i++;
          copyStart = i;
          runStart = i;
          continue;
        }
        if (ch === 60) {
          if (i + 1 < len && source.charCodeAt(i + 1) === 47) {
            JSX_CLOSING_TAG_RE.lastIndex = i;
            const closeMatch = JSX_CLOSING_TAG_RE.exec(source);
            if (closeMatch) {
              const closeTag = closeMatch[0];
              const closeName = closeTag.slice(2, -1).trim();
              out += ' '.repeat(i - runStart) + closeTag;
              i += closeTag.length;
              copyStart = i;
              runStart = i;
              let matchedIdx = -1;
              for (let k = jsxStack!.length - 1; k >= 0; k--) {
                const frame = jsxStack![k]!;
                if (frame.kind === 'expr') break;
                if (frame.kind === 'text' && frame.tagName === closeName) {
                  matchedIdx = k;
                  break;
                }
              }
              if (matchedIdx !== -1) {
                jsxStack!.length = matchedIdx;
              } else {
                jsxStack!.pop();
              }
              break;
            }
          } else {
            const tagName = readJsxTagName(source, i);
            if (tagName === '') {
              out += ' '.repeat(i - runStart) + '<>';
              i += 2;
              copyStart = i;
              runStart = i;
              if (hasMatchingClosingTag(source, i, '')) {
                jsxStack!.push({ kind: 'text', tagName: '' });
              }
              break;
            }
            if (tagName !== null) {
              out += ' '.repeat(i - runStart) + `<${tagName}`;
              i += 1 + tagName.length;
              copyStart = i;
              runStart = i;
              jsxStack!.push({ kind: 'tag', tagName, angleDepth: 0 });
              break;
            }
          }
        }
        if (ch === 10) {
          out += ' '.repeat(i - runStart) + '\n';
          i++;
          runStart = i;
          continue;
        }
        i++;
      }
      if (runStart < i) {
        out += ' '.repeat(i - runStart);
        copyStart = i;
      }
      continue;
    }

    const c = source.charCodeAt(i);

    // Comments and regexes / closing tags.
    if (c === 47) {
      const next = i + 1 < len ? source.charCodeAt(i + 1) : -1;
      if (next === 47) {
        if (i > copyStart) out += source.slice(copyStart, i);
        const commentStart = i;
        i += 2;
        while (i < len && source.charCodeAt(i) !== 10) i++;
        out += ' '.repeat(i - commentStart);
        if (i < len) {
          out += '\n';
          i++;
        }
        copyStart = i;
        continue;
      }
      if (next === 42) {
        if (i > copyStart) out += source.slice(copyStart, i);
        let runStart = i;
        i += 2;
        let closed = false;
        while (i < len) {
          const ch = source.charCodeAt(i);
          if (ch === 42 && i + 1 < len && source.charCodeAt(i + 1) === 47) {
            i += 2;
            out += ' '.repeat(i - runStart);
            closed = true;
            break;
          }
          if (ch === 10) {
            out += ' '.repeat(i - runStart) + '\n';
            i++;
            runStart = i;
            continue;
          }
          i++;
        }
        if (!closed) {
          out += ' '.repeat(i - runStart);
          inBlockComment = true;
        }
        copyStart = i;
        continue;
      }
      if (jsxTop !== undefined && jsxTop.kind === 'tag') {
        if (next === 62 && jsxTop.angleDepth === 0) {
          jsxStack!.pop();
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      let isOrphanJsxClosingTag = false;
      if (allowJsx && i > 0 && strippedCharCodeAt(out, source, copyStart, i - 1) === 60) {
        JSX_CLOSING_TAG_RE.lastIndex = i - 1;
        if (
          JSX_CLOSING_TAG_RE.test(source) &&
          canPrecedeExpression(out, source, copyStart, i - 1, closers)
        ) {
          isOrphanJsxClosingTag = true;
        }
      }
      if (!isOrphanJsxClosingTag && canPrecedeExpression(out, source, copyStart, i, closers)) {
        if (i > copyStart) out += source.slice(copyStart, i);
        const regex = consumeRegexLiteral(source, i);
        out += regex.masked;
        i = regex.nextIndex;
        copyStart = i;
        if (!regex.closed) {
          unterminatedRegex = true;
        }
        continue;
      }
      i++;
      continue;
    }

    if (jsxTop !== undefined && jsxTop.kind === 'tag') {
      if (c === 123) {
        braceDepth++;
        jsxStack!.push({ kind: 'expr', targetBraceDepth: braceDepth });
        i++;
        continue;
      }
      if (c === 61 && i + 1 < len && source.charCodeAt(i + 1) === 62) {
        i += 2;
        continue;
      }
      if (c === 60) {
        jsxTop.angleDepth++;
        i++;
        continue;
      }
      if (c === 62) {
        if (jsxTop.angleDepth > 0) {
          jsxTop.angleDepth--;
          i++;
          continue;
        }
        i++;
        if (hasMatchingClosingTag(source, i, jsxTop.tagName)) {
          jsxStack![jsxStack!.length - 1] = { kind: 'text', tagName: jsxTop.tagName };
        } else {
          jsxStack!.pop();
        }
        continue;
      }
    } else if (allowJsx && c === 60) {
      if (canPrecedeExpression(out, source, copyStart, i, closers)) {
        const tagName = readJsxTagName(source, i);
        if (tagName === '') {
          i += 2;
          if (hasMatchingClosingTag(source, i, '')) {
            jsxStack!.push({ kind: 'text', tagName: '' });
          }
          continue;
        }
        if (tagName !== null) {
          i += 1 + tagName.length;
          jsxStack!.push({ kind: 'tag', tagName, angleDepth: 0 });
          continue;
        }
      }
      i++;
      continue;
    }

    if (c === 39 || c === 34) {
      if (i > copyStart) out += source.slice(copyStart, i);
      const quoteChar = c === 39 ? "'" : '"';
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === 10) {
          unterminatedQuote = true;
          out += quoteChar + ' '.repeat(i - start - 1) + '\n';
          i++;
          closed = true;
          break;
        }
        if (ch === c) {
          out += quoteChar + ' '.repeat(i - start - 1) + quoteChar;
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        out += quoteChar + ' '.repeat(i - start - 1);
        unterminatedQuote = true;
      }
      copyStart = i;
      continue;
    }

    if (c === 96) {
      if (i > copyStart) out += source.slice(copyStart, i);
      out += '`';
      templateStack.push(true);
      i++;
      copyStart = i;
      continue;
    }

    if (c === 40) {
      bracketDepth++;
      parenStack.push(classifyOpenParen(out, source, copyStart, i, closers));
      i++;
      continue;
    }
    if (c === 41) {
      bracketDepth--;
      closers.lastClosedParenPos = i;
      closers.lastClosedParenKind = parenStack.length > 0 ? parenStack.pop()! : PAREN_EXPR;
      i++;
      continue;
    }
    if (c === 91) {
      squareDepth++;
      i++;
      continue;
    }
    if (c === 93) {
      squareDepth--;
      i++;
      continue;
    }
    if (c === 123) {
      braceDepth++;
      braceStack.push(classifyOpenBrace(out, source, copyStart, i, closers));
      i++;
      continue;
    }
    if (c === 125) {
      braceDepth--;
      if (
        templateStack.length > 0 &&
        templateStack[templateStack.length - 1] === false &&
        placeholderTargetDepth.length > 0 &&
        braceDepth === (placeholderTargetDepth[placeholderTargetDepth.length - 1] ?? 0) - 1
      ) {
        if (i >= copyStart) out += source.slice(copyStart, i + 1);
        templateStack[templateStack.length - 1] = true;
        placeholderTargetDepth.pop();
        i++;
        copyStart = i;
        continue;
      }
      if (
        jsxTop !== undefined &&
        jsxTop.kind === 'expr' &&
        braceDepth === jsxTop.targetBraceDepth - 1
      ) {
        jsxStack!.pop();
      } else {
        closers.lastClosedBracePos = i;
        closers.lastClosedBraceKind = braceStack.length > 0 ? braceStack.pop()! : BRACE_BLOCK;
      }
      i++;
      continue;
    }
    i++;
  }

  if (copyStart < len) {
    out += source.slice(copyStart, len);
  }

  const unbalanced =
    bracketDepth !== 0 || squareDepth !== 0 || braceDepth !== 0 || templateStack.length !== 0;

  let openTemplatePlaceholder = false;
  for (let t = 0; t < templateStack.length; t++) {
    if (!templateStack[t]) {
      openTemplatePlaceholder = true;
      break;
    }
  }
  const openQuote = unterminatedQuote || unterminatedRegex;
  const openBlockComment = inBlockComment;

  return {
    stripped: out,
    unbalanced,
    openTemplatePlaceholder,
    openQuote,
    openBlockComment,
  };
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    code === 10 ||
    code === 13 ||
    code === 9 ||
    code === 11 ||
    code === 12
  );
}

function isIdentifierCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

function isNonOperatorDelimiterCode(code: number): boolean {
  return (
    code === 40 ||
    code === 41 ||
    code === 91 ||
    code === 93 ||
    code === 123 ||
    code === 125 ||
    code === 59 ||
    code === 44 ||
    code === 39 ||
    code === 34 ||
    code === 96
  );
}

function isWhitespaceOnly(code: string): boolean {
  const len = code.length;
  for (let i = 0; i < len; i++) {
    const ch = code.charCodeAt(i);
    if (ch > 32 && ch < 127) return false;
    if (ch >= 127) return code.trim() === '';
    if (!isWhitespaceCode(ch)) return false;
  }
  return true;
}

/**
 * Pull the last non-whitespace token from a comment-stripped string.
 * Words match `[A-Za-z_$][A-Za-z0-9_$]*`; operators match a sticky
 * suffix scan (`=>`, `&&`, `||`, `===`, ...). Returns the empty
 * string when the buffer is whitespace-only.
 */
function lastSignificantTokenBefore(stripped: string, endExclusive: number): string {
  // Trim trailing whitespace.
  let end = Math.min(stripped.length, Math.max(0, endExclusive));
  while (end > 0 && isWhitespaceCode(stripped.charCodeAt(end - 1))) end--;
  if (end === 0) return '';

  const lastCode = stripped.charCodeAt(end - 1);
  // Identifier-style token.
  if (isIdentifierCode(lastCode)) {
    let start = end - 1;
    while (start > 0 && isIdentifierCode(stripped.charCodeAt(start - 1))) {
      start--;
    }
    return stripped.slice(start, end);
  }
  if (isNonOperatorDelimiterCode(lastCode)) {
    return stripped.slice(end - 1, end);
  }
  // Operator-style token: walk backward over non-word, non-space, non-delimiter
  // characters (cap at 4 chars — longest we care about is `>>>=`).
  let start = end - 1;
  while (start > 0 && end - start < 4) {
    const prevCode = stripped.charCodeAt(start - 1);
    if (
      isWhitespaceCode(prevCode) ||
      isIdentifierCode(prevCode) ||
      isNonOperatorDelimiterCode(prevCode)
    ) {
      break;
    }
    start--;
  }
  return stripped.slice(start, end);
}

function lastSignificantToken(stripped: string): string {
  return lastSignificantTokenBefore(stripped, stripped.length);
}

/**
 * Auto-pair-aware sweep. Monaco (and every modern code editor)
 * automatically inserts a matching close-bracket when the user types
 * an open-bracket — so a buffer the user perceives as `for (let i = `
 * actually reads as `for (let i = )` with balanced brackets. The
 * heuristic above would clear the gate because the last token is `)`.
 *
 * This walk catches the auto-pair case: at every close-bracket
 * position in the buffer, ask what the previous significant token
 * is. If it is a trailing-incomplete operator or keyword (modulo the
 * postfix-only `++` / `--` carve-out), the buffer is incomplete.
 *
 * Examples that flag incomplete:
 *
 *   - `for (let i = )` — last token before `)` is `=`.
 *   - `const arr = [, ]` — last token before `]` is `,`, and the
 *     token before that comma is the opener.
 *   - `items.map((x) => )` — last token before final `)` is `=>`.
 *   - `if (x === )` — last token before `)` is `===`.
 *
 * Carve-outs (stay ready):
 *
 *   - `() => {}` — `}` is preceded by `{`, not by an operator.
 *   - `(a + b)` — last token before `)` is `b`.
 *   - `[1, 2]` and `[1, 2,]` — valid array literals.
 *   - `i++)` — `++` is a postfix operator and does not need a right
 *     operand; treat as complete.
 */
function hasAutoPairTrap(stripped: string): boolean {
  const len = stripped.length;
  for (let i = 0; i < len; i++) {
    const code = stripped.charCodeAt(i);
    if (code !== 41 && code !== 93 && code !== 125) continue;
    // Walk backward past whitespace.
    let j = i - 1;
    while (j >= 0 && isWhitespaceCode(stripped.charCodeAt(j))) j--;
    if (j < 0) continue;
    // Read the previous token at position j, walking backward.
    const previousToken = lastSignificantTokenBefore(stripped, j + 1);
    if (previousToken === '') continue;
    // Postfix `++` and `--` legitimately appear before `)`. They are
    // self-contained operators that produce a value.
    if (previousToken === '++' || previousToken === '--') continue;
    // Trailing commas before a close delimiter are valid JS / TS in
    // arrays, objects, and function calls. Keep gating only when the
    // comma follows an opener or another incomplete token, e.g. `(,)`
    // or `{ a: , }`. This avoids pausing formatted code such as
    // `fn(a, b,)`, which is common after Prettier-style wrapping.
    if (previousToken === ',') {
      const tokenBeforeComma = lastSignificantTokenBefore(stripped, j);
      if (
        tokenBeforeComma !== '' &&
        tokenBeforeComma !== '(' &&
        tokenBeforeComma !== '[' &&
        tokenBeforeComma !== '{' &&
        !TRAILING_INCOMPLETE_OPERATORS.has(tokenBeforeComma) &&
        !TRAILING_INCOMPLETE_KEYWORDS.has(tokenBeforeComma)
      ) {
        continue;
      }
      return true;
    }
    if (TRAILING_INCOMPLETE_OPERATORS.has(previousToken)) return true;
    if (TRAILING_INCOMPLETE_KEYWORDS.has(previousToken)) return true;
  }
  return false;
}

/** Strip JS/TS comments, strings, templates, and regexes while preserving offsets. */
export function stripJsCommentsAndStrings(source: string): string {
  return scanSource(source, true).stripped;
}

function incompleteOrJsxOk(
  stripped: string,
  options: AutoRunGateOptions | undefined
): AutoRunGateResult {
  if (
    options?.allowJsx === true &&
    (options.isJsxFile === true || JSX_STRIPPED_SYNTAX_RE.test(stripped))
  ) {
    return { ready: true, reason: 'ok' };
  }
  return { ready: false, reason: 'incomplete' };
}

/**
 * Public gate. Returns `{ ready: true }` for non-JS/TS languages,
 * empty buffers, and otherwise-balanced JS/TS source. Returns
 * `{ ready: false, reason: 'incomplete' }` when the source has an
 * unclosed structural region (bracket, quote, template, block
 * comment), ends on a trailing operator / keyword, or contains an
 * auto-pair-trapped operator hanging before a close-bracket.
 */
export function isLikelyComplete(
  language: string,
  code: string,
  options?: AutoRunGateOptions
): AutoRunGateResult {
  if (isWhitespaceOnly(code)) {
    return { ready: false, reason: 'empty' };
  }

  if (!isGatedLanguage(language)) {
    return { ready: true, reason: 'ok' };
  }

  const scan = scanSource(code, options?.allowJsx === true);

  // Unclosed quotes, block comments, and template placeholders stay gated even in JSX.
  if (scan.openTemplatePlaceholder || scan.openQuote || scan.openBlockComment) {
    return { ready: false, reason: 'incomplete' };
  }

  if (scan.unbalanced) {
    return incompleteOrJsxOk(scan.stripped, options);
  }

  // Auto-pair defense. Walks the comment-stripped buffer once; cheap.
  if (hasAutoPairTrap(scan.stripped)) {
    return incompleteOrJsxOk(scan.stripped, options);
  }

  const token = lastSignificantToken(scan.stripped);
  if (token === '') {
    // Comment-only buffers have no significant token; treat as ok
    // because there is nothing to execute anyway.
    return { ready: true, reason: 'ok' };
  }

  if (TRAILING_INCOMPLETE_OPERATORS.has(token)) {
    return incompleteOrJsxOk(scan.stripped, options);
  }

  if (TRAILING_INCOMPLETE_KEYWORDS.has(token)) {
    return incompleteOrJsxOk(scan.stripped, options);
  }

  return { ready: true, reason: 'ok' };
}
