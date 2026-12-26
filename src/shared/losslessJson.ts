/**
 * Lossless JSON parsing, formatting, and minifying.
 *
 * Preserves numbers beyond `Number.MAX_SAFE_INTEGER` (and non-canonical
 * literals such as `1.0`, `1e400`, duplicate keys, and string escapes in
 * formatting/minifying) without any external dependencies.
 */

type RawJsonValue = { readonly rawJSON: string };
type RawJsonFactory = (source: string) => RawJsonValue;
type IsRawJsonFn = (value: unknown) => value is RawJsonValue;
type SourceReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

/** Cap on indentation spaces inserted by `formatJsonLossless` to stop quadratic OOM on pathological nesting. */
const MAX_ADDED_INDENT_CHARS = 32 * 1024 * 1024;

function getJsonRawApis(): { rawJSON?: RawJsonFactory; isRawJSON?: IsRawJsonFn } {
  return JSON as unknown as { rawJSON?: RawJsonFactory; isRawJSON?: IsRawJsonFn };
}

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isJsonDelimiter(code: number): boolean {
  return (
    isJsonWhitespace(code) ||
    code === 123 || // {
    code === 125 || // }
    code === 91 || // [
    code === 93 || // ]
    code === 44 || // ,
    code === 58 || // :
    code === 34 // "
  );
}

function normalizeIndent(spaces: number): number {
  return Number.isFinite(spaces) ? Math.min(10, Math.floor(spaces)) : 0;
}

interface NormalizedDecimal {
  readonly negative: boolean;
  readonly digits: string;
  readonly exp: bigint;
}

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function normalizeDecimal(text: string): NormalizedDecimal {
  let negative = false;
  let body = text;
  if (body.startsWith('-')) {
    negative = true;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    body = body.slice(1);
  }
  const expIndex = body.search(/[eE]/);
  const mantissa = expIndex === -1 ? body : body.slice(0, expIndex);
  const rawExp = expIndex === -1 ? '0' : body.slice(expIndex + 1);
  const expPart = rawExp.startsWith('+') ? rawExp.slice(1) : rawExp;
  const dotIndex = mantissa.indexOf('.');
  const intPart = dotIndex === -1 ? mantissa : mantissa.slice(0, dotIndex);
  const fracPart = dotIndex === -1 ? '' : mantissa.slice(dotIndex + 1);
  const raw = intPart + fracPart;

  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) === 48) start += 1;
  if (start === raw.length) {
    return { negative: false, digits: '', exp: 0n };
  }
  let end = raw.length - 1;
  while (end > start && raw.charCodeAt(end) === 48) end -= 1;

  const trailingZeros = BigInt(raw.length - 1 - end);
  const exp = BigInt(expPart) - BigInt(fracPart.length) + trailingZeros;
  return { negative, digits: raw.slice(start, end + 1), exp };
}

/**
 * Exact arbitrary-precision comparison of two decimal strings without IEEE-754
 * rounding or string expansion. Returns `-1`, `0`, or `1`, or `null` when
 * either input is not a valid decimal number.
 */
export function compareLosslessNumbers(a: string, b: string): -1 | 0 | 1 | null {
  const leftText = a.trim();
  const rightText = b.trim();
  if (!DECIMAL_NUMBER.test(leftText) || !DECIMAL_NUMBER.test(rightText)) return null;

  const left = normalizeDecimal(leftText);
  const right = normalizeDecimal(rightText);

  const leftZero = left.digits === '';
  const rightZero = right.digits === '';
  if (leftZero && rightZero) return 0;
  if (leftZero) return right.negative ? 1 : -1;
  if (rightZero) return left.negative ? -1 : 1;

  if (left.negative !== right.negative) {
    return left.negative ? -1 : 1;
  }

  const leftMsdExp = left.exp + BigInt(left.digits.length - 1);
  const rightMsdExp = right.exp + BigInt(right.digits.length - 1);

  let magCmp: -1 | 0 | 1 = 0;
  if (leftMsdExp !== rightMsdExp) {
    magCmp = leftMsdExp < rightMsdExp ? -1 : 1;
  } else if (left.digits !== right.digits) {
    magCmp = left.digits < right.digits ? -1 : 1;
  }

  return left.negative ? (magCmp === 0 ? 0 : magCmp === 1 ? -1 : 1) : magCmp;
}

function hasNumericPrecisionLoss(source: string, num: number): boolean {
  if (!Number.isFinite(num)) return true;
  if (/^-?\d+$/.test(source) && !Number.isSafeInteger(num)) return true;
  const src = normalizeDecimal(source);
  if (src.digits === '') return false;
  if (num === 0) return true;
  const canon = normalizeDecimal(String(num));
  return src.negative !== canon.negative || src.digits !== canon.digits || src.exp !== canon.exp;
}

/**
 * Parse JSON while wrapping non-canonical or precision-losing number literals
 * in `JSON.rawJSON(source)` when the runtime supports it. Falls back to plain
 * `JSON.parse` on runtimes without `JSON.rawJSON` / `JSON.isRawJSON`.
 */
export function parseJsonLossless(text: string): unknown {
  const { rawJSON, isRawJSON } = getJsonRawApis();
  if (typeof rawJSON !== 'function' || typeof isRawJSON !== 'function') {
    return JSON.parse(text);
  }
  const reviver: SourceReviver = (_key, value, context) =>
    typeof value === 'number' && context?.source !== undefined && String(value) !== context.source
      ? rawJSON(context.source)
      : value;
  try {
    return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
  } catch (error) {
    // V8 walks revivers recursively while plain JSON.parse is iterative, so deep nesting falls back safely.
    if (error instanceof RangeError) {
      return JSON.parse(text);
    }
    throw error;
  }
}

/** Whether `value` is a `JSON.rawJSON` wrapper produced by `parseJsonLossless`. */
export function isRawJsonNumber(value: unknown): value is RawJsonValue {
  const { isRawJSON } = getJsonRawApis();
  return typeof isRawJSON === 'function' && isRawJSON(value);
}

/** Whether `value` represents a JSON number (either plain `number` or `JSON.rawJSON`). */
export function isJsonNumber(value: unknown): boolean {
  return typeof value === 'number' || isRawJsonNumber(value);
}

/** Whether `value` is a JSON object or array, excluding `JSON.rawJSON` wrappers. */
export function isJsonContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object' && !isRawJsonNumber(value);
}

/** Whether `value` is a plain JSON object (not null, array, or `JSON.rawJSON`). */
export function isJsonPlainObject(value: unknown): value is Record<string, unknown> {
  return isJsonContainer(value) && !Array.isArray(value);
}

/**
 * Text representation of a JSON number: canonical `String(num)` when IEEE-754
 * preserves the exact value, exact source text when precision is lost, and
 * `null` for non-numbers.
 */
export function jsonNumberText(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  if (!isRawJsonNumber(value)) return null;
  const source = value.rawJSON;
  const num = Number(source);
  return hasNumericPrecisionLoss(source, num) ? source : String(num);
}

/**
 * Unwrap lossless `JSON.rawJSON` numbers (such as `1.0`, `10.50`, `1e3`, `-0`)
 * back to plain `number`s while keeping precision-losing wrappers intact.
 */
export function normalizeLosslessNumber(value: unknown): unknown {
  if (!isRawJsonNumber(value)) return value;
  const source = value.rawJSON;
  const num = Number(source);
  if (hasNumericPrecisionLoss(source, num)) return value;
  return Object.is(num, -0) ? 0 : num;
}

/** Best-effort JS `number` for numeric math (gauges, bar scales); `null` for non-numbers. */
export function jsonNumericValue(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (isRawJsonNumber(value)) return Number(value.rawJSON);
  return null;
}

function scanStringEnd(input: string, start: number): number {
  const len = input.length;
  let i = start + 1;
  while (i < len) {
    const code = input.charCodeAt(i);
    if (code === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (code === 34 /* " */) {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

function skipWhitespace(input: string, index: number): number {
  const len = input.length;
  let i = index;
  while (i < len && isJsonWhitespace(input.charCodeAt(i))) i += 1;
  return i;
}

function minifyValidatedJson(input: string): string {
  const len = input.length;
  const out: string[] = [];
  let i = 0;
  let chunkStart = -1;

  while (i < len) {
    const code = input.charCodeAt(i);
    if (isJsonWhitespace(code)) {
      if (chunkStart !== -1) {
        out.push(input.slice(chunkStart, i));
        chunkStart = -1;
      }
      i += 1;
      continue;
    }
    if (chunkStart === -1) chunkStart = i;
    if (code === 34 /* " */) {
      i = scanStringEnd(input, i);
      continue;
    }
    i += 1;
  }
  if (chunkStart !== -1) {
    out.push(input.slice(chunkStart, len));
  }
  return out.join('');
}

function formatValidatedJson(input: string, indent: number): string {
  const len = input.length;
  const out: string[] = [];
  let depth = 0;
  let addedIndentChars = 0;
  let i = skipWhitespace(input, 0);

  const pushNewlineIndent = () => {
    const pad = indent * depth;
    addedIndentChars += pad;
    if (addedIndentChars > MAX_ADDED_INDENT_CHARS) {
      throw new RangeError('Formatted JSON indentation exceeds maximum size');
    }
    out.push('\n', ' '.repeat(pad));
  };

  while (i < len) {
    const code = input.charCodeAt(i);
    if (code === 34 /* " */) {
      const end = scanStringEnd(input, i);
      out.push(input.slice(i, end));
      i = skipWhitespace(input, end);
      continue;
    }
    if (code === 123 /* { */ || code === 91 /* [ */) {
      const next = skipWhitespace(input, i + 1);
      const closeCode = code === 123 ? 125 : 93;
      if (next < len && input.charCodeAt(next) === closeCode) {
        out.push(code === 123 ? '{}' : '[]');
        i = skipWhitespace(input, next + 1);
      } else {
        out.push(code === 123 ? '{' : '[');
        depth += 1;
        pushNewlineIndent();
        i = next;
      }
      continue;
    }
    if (code === 125 /* } */ || code === 93 /* ] */) {
      depth -= 1;
      pushNewlineIndent();
      out.push(code === 125 ? '}' : ']');
      i = skipWhitespace(input, i + 1);
      continue;
    }
    if (code === 44 /* , */) {
      out.push(',');
      pushNewlineIndent();
      i = skipWhitespace(input, i + 1);
      continue;
    }
    if (code === 58 /* : */) {
      out.push(': ');
      i = skipWhitespace(input, i + 1);
      continue;
    }
    const start = i;
    i += 1;
    while (i < len && !isJsonDelimiter(input.charCodeAt(i))) i += 1;
    out.push(input.slice(start, i));
    i = skipWhitespace(input, i);
  }

  return out.join('');
}

/**
 * Validate JSON and strip insignificant whitespace without altering number
 * tokens, duplicate keys, or string escape sequences.
 */
export function minifyJsonLossless(input: string): string {
  JSON.parse(input);
  return minifyValidatedJson(input);
}

/**
 * Validate JSON and re-indent outside string literals without altering number
 * tokens, duplicate keys, or string escape sequences. Throws `RangeError` if
 * added indentation exceeds `MAX_ADDED_INDENT_CHARS`.
 */
export function formatJsonLossless(input: string, spaces: number): string {
  JSON.parse(input);
  const indent = normalizeIndent(spaces);
  return indent <= 0 ? minifyValidatedJson(input) : formatValidatedJson(input, indent);
}

/**
 * Parse once via `parseJsonLossless`, minify in one scan, and format in one
 * scan. If formatting exceeds the indentation cap, returns `formatted: null`
 * while keeping `minified` and `parsed`.
 */
export function parseAndFormatJsonLossless(
  input: string,
  spaces: number
): { formatted: string | null; minified: string; parsed: unknown } {
  const parsed = parseJsonLossless(input);
  const minified = minifyValidatedJson(input);
  const indent = normalizeIndent(spaces);
  let formatted: string | null;
  if (indent <= 0) {
    formatted = minified;
  } else {
    try {
      formatted = formatValidatedJson(input, indent);
    } catch (error) {
      if (error instanceof RangeError) {
        formatted = null;
      } else {
        throw error;
      }
    }
  }
  return { formatted, minified, parsed };
}
