/**
 * "Explain this error" request builder (pure core).
 *
 * Per `docs/LOCAL_AI_ADR.md`, the first AI feature is opt-in error
 * explanation over a BYO-API-key, OpenAI-compatible `/chat/completions`
 * endpoint. This module builds the request AND a human-readable **preview**
 * of exactly what would leave the device, so the consent surface can show the
 * user the payload before anything is sent. It performs **no network I/O** —
 * the provider client + UI are following slices, gated on ADR sign-off.
 *
 * Privacy posture (the "no silent network call" brand principle):
 *   - Obvious secrets in the code excerpt are redacted before the preview is
 *     even built (defense in depth; the preview is the real control).
 *   - The excerpt + error text are bounded so a giant buffer can't be sent by
 *     accident.
 *   - Nothing here reaches the wire; a later work does the POST, only on an
 *     explicit user action.
 */

import { looksSecret } from '../httpEnvironment';
import { redactSqlSecrets } from '../sqlStatements';

/** Max characters of code context included in the prompt. */
export const MAX_EXPLAIN_CODE_CHARS = 4000;
/** Max characters of the error message included in the prompt. */
const MAX_EXPLAIN_ERROR_CHARS = 2000;

export const REDACTED = '<redacted>';

/**
 * High-confidence, name-independent secret token shapes. These are redacted
 * anywhere they appear (not just in assignments) because their format alone
 * identifies them as a credential.
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g, // OpenAI-style
  /sk-ant-[A-Za-z0-9_-]{16,}/g, // Anthropic
  /ghp_[A-Za-z0-9]{20,}/g, // GitHub PAT
  /gho_[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /AIza[0-9A-Za-z_-]{30,}/g, // Google API key
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /gh[sur]_[A-Za-z0-9]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
  /\bBasic\s+(?![a-z]+(?=$|[\s"',;}\]]))[A-Za-z0-9+/]{12,}={0,2}(?=$|[\s"',;}\]])/g,
  // Without an END line, only key material that follows the header is masked (a key cut by a size cap), not the rest of the text.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[ \t]*\r?\n(?:[A-Za-z][\w-]*:[^\n]*\r?\n)*(?:[A-Za-z0-9+/=]{16,}[ \t]*(?:\r?\n|$))+[A-Za-z0-9+/=]*)/g,
];

/** An assignment of a quoted string to an identifier: `NAME = "value"`, `"NAME": 'value'`, `NAME := `value``. */
const SECRET_ASSIGN =
  /(^[ \t]*|[ \t]*[{,;][ \t]*)(?:(const |let |var |export[ \t]+(?:const |let |var )?))?(["']?)([A-Za-z_$][\w$.]*(?:-[A-Za-z0-9_$.]+)*)\3([ \t]*(?::=|[:=])[ \t]*)(["'`])((?:\\.|\\$|(?!\6)[^\\])*)(\6|$)/g;

/** The password in a URL's user info, the part between the user name and `@`. */
const URL_CREDENTIALS = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)([^@\s/]+)@/gi;

function redactUrlCredentials(text: string): RedactionResult {
  let redactedCount = 0;
  const code = text.replace(URL_CREDENTIALS, (match, head: string, pass: string) => {
    if (pass === REDACTED) return match;
    redactedCount += 1;
    return `${head}${REDACTED}@`;
  });
  return { code, redactedCount };
}

export interface RedactionResult {
  readonly code: string;
  /** Number of values masked. */
  readonly redactedCount: number;
}

/** Mask token-shaped values, URL userinfo credentials, and secret-named quoted assignments. Pure; never throws. */
export function redactSecretsFromCode(code: string): RedactionResult {
  let redactedCount = 0;

  let out = code;
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, () => {
      redactedCount += 1;
      return REDACTED;
    });
  }

  const urlMasked = redactUrlCredentials(out);
  out = urlMasked.code;
  redactedCount += urlMasked.redactedCount;

  out = out
    .split(/\r?\n/u)
    .map((line) =>
      line.replace(
        SECRET_ASSIGN,
        (full, prefix: string, decl: string | undefined, keyQuote: string, key: string, sep: string, valQuote: string, val: string, valClose: string) => {
          if (!looksSecretName(key) || val.length === 0 || val.includes(REDACTED)) return full;
          redactedCount += 1;
          return `${prefix}${decl ?? ''}${keyQuote}${key}${keyQuote}${sep}${valQuote}${REDACTED}${valClose}`;
        }
      )
    )
    .join('\n');

  return { code: out, redactedCount };
}

/** `redactSecretsFromCode`, after SQL's own mask, which reads literals the line-based one cannot. */
export function redactSecretsFromExcerpt(code: string, language: string): RedactionResult {
  const masked = language === 'sql' ? redactSqlSecrets(code) : code;
  const result = redactSecretsFromCode(masked);
  return { code: result.code, redactedCount: result.redactedCount + (masked === code ? 0 : 1) };
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n… [truncated]`;
}

export interface ExplainErrorInput {
  /** The error message / traceback the run produced. */
  readonly errorMessage: string;
  /** The code excerpt to include as context. */
  readonly code: string;
  /** Language id (e.g. `python`, `javascript`). */
  readonly language: string;
  /** Optional file name for context. */
  readonly filename?: string;
  /**
   * One-sentence description of the runtime the code executed in (from
   * `runtimeNoteFor`). Keeps the model from suggesting fixes the runtime
   * cannot execute (e.g. pip installs under Pyodide). Included in the user
   * content, so it is always visible in the consent preview.
   */
  readonly runtimeNote?: string;
  /** Human language the answer should be written in (from `answerLanguageFor`). */
  readonly answerLanguage?: string;
  /** Redact obvious secrets before building the request. Defaults to true. */
  readonly redact?: boolean;
  /** Optional model id to request (provider-specific). */
  readonly model?: string;
  /**
   * Values the program last held, by name, sent only when the user ticks
   * Include runtime values. Redacted and capped by `formatRuntimeValues`.
   */
  readonly runtimeValues?: Readonly<Record<string, string>>;
}

/**
 * A `key: value`, `key=value` or `key => value` pair inside a serialized value,
 * so nested secret fields are masked too. A value that opens an object or a
 * list is not consumed, so the keys inside it are scanned in turn, and a quoted
 * value cut short by the cap runs to the end.
 */
// Linear-time head matcher: rejects starting after `-` in `--` chains and forbids consecutive `--` in keys.
const PAIR_HEAD = /(["']?)(?<![\w$])(?<![\w$]-)([A-Za-z_$][\w$]*(?:-[A-Za-z0-9_$]+)*)\1(\s*(?:=>|[:=])\s*)/g;
const UNQUOTED_PAIR_STOP = /[,}\]);&"']/;
/** Names that hold credentials in runtime values beyond what `looksSecret` covers. */
const RUNTIME_SECRET_NAME = /^(?:authorization|cookie|set-cookie|credentials?|auth|session|x-api-key)$/i;

/** `looksSecret`, plus leading initialisms (`APIKey`, `AWSSecret`) and header-style names. */
export function looksSecretName(name: string): boolean {
  const split = name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/-/g, '_');
  return looksSecret(split) || RUNTIME_SECRET_NAME.test(name);
}

function redactPairsInLine(line: string): RedactionResult {
  let out = '';
  let cursor = 0;
  let redactedCount = 0;
  PAIR_HEAD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAIR_HEAD.exec(line)) !== null) {
    const key = match[2]!;
    const afterSep = match.index + match[0].length;
    // Advance only past the key/separator when non-secret so nested or later pairs still get scanned.
    if (!looksSecretName(key) || afterSep >= line.length) continue;

    const first = line[afterSep]!;
    if (first === '{' || first === '[') continue;

    let valueEnd: number;
    if (first === '"' || first === "'" || first === '`') {
      let pos = afterSep + 1;
      let escaped = false;
      while (pos < line.length) {
        const ch = line[pos]!;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === first) {
          pos += 1;
          break;
        }
        pos += 1;
      }
      valueEnd = pos;
    } else {
      let pos = afterSep;
      while (pos < line.length && !UNQUOTED_PAIR_STOP.test(line[pos]!)) {
        pos += 1;
      }
      valueEnd = pos;
    }

    if (valueEnd <= afterSep) continue;
    const rawValue = line.slice(afterSep, valueEnd);
    if (rawValue.includes(REDACTED)) continue;
    out += `${line.slice(cursor, afterSep)}${REDACTED}`;
    cursor = valueEnd;
    redactedCount += 1;
    PAIR_HEAD.lastIndex = valueEnd;
  }
  if (cursor === 0) return { code: line, redactedCount: 0 };
  out += line.slice(cursor);
  return { code: out, redactedCount };
}

/**
 * Program output (Console rows, an error): on top of `redactSecretsFromCode`,
 * secret-named `key: value` / `key=value` pairs anywhere on a line and URL
 * passwords are masked, as printed env vars and connection strings show them.
 */
export function redactSecretsFromOutput(text: string): RedactionResult {
  const base = redactSecretsFromCode(text);
  let redactedCount = base.redactedCount;
  const code = base.code
    .split('\n')
    .map(line => {
      const paired = redactPairsInLine(line);
      redactedCount += paired.redactedCount;
      const urlMasked = redactUrlCredentials(paired.code);
      redactedCount += urlMasked.redactedCount;
      return urlMasked.code;
    })
    .join('\n');
  return { code, redactedCount };
}

/** Most names, characters per value and characters overall sent as runtime values. */
const MAX_RUNTIME_VALUES = 30;
const MAX_RUNTIME_VALUE_CHARS = 200;
const MAX_RUNTIME_VALUES_CHARS = 2000;

/**
 * `name = value` lines for the prompt: a secret-looking name hides its value,
 * token-shaped values are masked, and each value and the whole block are capped.
 */
export function formatRuntimeValues(values: Readonly<Record<string, string>>): RedactionResult {
  let redactedCount = 0;
  const lines: string[] = [];
  for (const [name, raw] of Object.entries(values).slice(0, MAX_RUNTIME_VALUES)) {
    let value: string;
    if (looksSecretName(name)) {
      redactedCount += 1;
      value = REDACTED;
    } else {
      const paired = redactPairsInLine(raw.replace(/\s+/g, ' '));
      redactedCount += paired.redactedCount;
      const urlMasked = redactUrlCredentials(paired.code);
      redactedCount += urlMasked.redactedCount;
      value = urlMasked.code;
      for (const pattern of TOKEN_PATTERNS) {
        value = value.replace(pattern, () => {
          redactedCount += 1;
          return REDACTED;
        });
      }
      if (value.length > MAX_RUNTIME_VALUE_CHARS) value = `${value.slice(0, MAX_RUNTIME_VALUE_CHARS)}…`;
    }
    lines.push(`${name} = ${value}`);
  }
  return { code: clip(lines.join('\n'), MAX_RUNTIME_VALUES_CHARS), redactedCount };
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface ExplainErrorRequest {
  /** Optional model id, passed through to the provider. */
  readonly model?: string;
  /** OpenAI-compatible chat messages. */
  readonly messages: readonly ChatMessage[];
  /**
   * Human-readable rendering of EXACTLY what would leave the device. The
   * consent surface shows this before sending; if the user cancels, nothing
   * is transmitted.
   */
  readonly preview: string;
  /** True when redaction masked at least one secret in the excerpt. */
  readonly redacted: boolean;
  /**
   * How many secrets redaction masked. Drives the visible "N secrets
   * redacted" consent indicator the Local AI ADR requires (a bare boolean
   * can't render an accurate count). 0 when nothing was masked.
   */
  readonly redactedCount: number;
}

const ANSWER_LANGUAGES: Readonly<Record<string, string>> = { es: 'Spanish' };

/** Maps a UI locale to the answer language; undefined keeps the model default (English). */
export function answerLanguageFor(locale: string | undefined): string | undefined {
  return locale ? ANSWER_LANGUAGES[locale.split('-')[0]!] : undefined;
}

export function answerLanguageLine(answerLanguage: string | undefined): string {
  return answerLanguage ? `Answer in: ${answerLanguage}\n` : '';
}

const SYSTEM_PROMPT =
  'You are a concise programming assistant embedded in a code editor. ' +
  'Explain the error the user hit and suggest a concrete fix. Base your answer ' +
  'only on the code and error provided — do not invent code the user did not ' +
  'share, and do not ask for their API keys or secrets. When a Runtime is ' +
  'described, keep the fix compatible with it and do not suggest tools or ' +
  'packages that runtime cannot run.';

/** The human-readable rendering of exactly these messages, as the consent surface shows them. */
export function previewOf(messages: readonly ChatMessage[]): string {
  return 'The following will be sent to your configured AI endpoint:\n\n' + messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n');
}

/**
 * Build the provider-agnostic "explain this error" request plus the consent
 * preview. Pure — no network. The caller sends the request only after the
 * user approves the preview.
 */
export function buildExplainErrorRequest(
  input: ExplainErrorInput
): ExplainErrorRequest {
  const redact = input.redact !== false;
  const redaction = redact
    ? redactSecretsFromExcerpt(input.code, input.language)
    : { code: input.code, redactedCount: 0 };

  const code = clip(redaction.code, MAX_EXPLAIN_CODE_CHARS);
  const errorMessage = clip(input.errorMessage, MAX_EXPLAIN_ERROR_CHARS);
  const fileLabel = input.filename ? ` (${input.filename})` : '';
  const values = input.runtimeValues && Object.keys(input.runtimeValues).length > 0 ? formatRuntimeValues(input.runtimeValues) : null;

  const runtimeLine = input.runtimeNote
    ? `Runtime: ${input.runtimeNote}\n`
    : '';
  const userContent =
    `Language: ${input.language}${fileLabel}\n` +
    runtimeLine +
    answerLanguageLine(input.answerLanguage) +
    `\nError:\n${errorMessage}\n\n` +
    `Code:\n\`\`\`${input.language}\n${code}\n\`\`\`` +
    (values ? `\n\nRuntime values:\n${values.code}` : '');

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];

  const preview = previewOf(messages);

  const redactedCount = redaction.redactedCount + (values?.redactedCount ?? 0);
  const request: ExplainErrorRequest = {
    messages,
    preview,
    redacted: redactedCount > 0,
    redactedCount,
  };
  return input.model ? { ...request, model: input.model } : request;
}
