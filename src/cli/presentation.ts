// SPDX-License-Identifier: MIT
/** Stable CLI diagnostics and ANSI color policy. */

import type { CliColorMode } from './commandModel';
import type { CliIo } from './io';

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  cyan: '\u001b[36m',
  green: '\u001b[32m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
} as const;

export interface CliOutputOptions {
  json: boolean;
  quiet: boolean;
  color?: CliColorMode;
}

export interface CliFailure {
  label: string;
  reason: string;
  detail: string;
  extra?: Readonly<Record<string, unknown>>;
}

export interface CliEvidenceRedaction {
  readonly version: string;
  readonly count: number;
}

export interface CliEvidenceBudget {
  readonly maxBytes: number;
  readonly usedBytes: number;
  readonly truncated: boolean;
}

export interface CliEvidenceEnvelopeInput<T extends Record<string, unknown>> {
  readonly kind: string;
  readonly ok: boolean;
  readonly status: string;
  readonly redaction: CliEvidenceRedaction;
  readonly truncated: boolean;
  readonly truncatedFields?: readonly string[];
  readonly untrusted: readonly string[];
  readonly budget?: CliEvidenceBudget;
  readonly data: T;
}

/**
 * Shared read-only evidence envelope matching Desktop MCP keys
 * (`schemaVersion`, `redaction`, `truncated`, `truncatedFields`, `untrusted`).
 */
export function buildEvidenceEnvelope<T extends Record<string, unknown>>(
  input: CliEvidenceEnvelopeInput<T>
) {
  return {
    ...input.data,
    schemaVersion: 1 as const,
    kind: input.kind,
    ok: input.ok,
    status: input.status,
    redaction: { version: input.redaction.version, count: input.redaction.count },
    truncated: input.truncated,
    ...(input.truncatedFields && input.truncatedFields.length > 0
      ? { truncatedFields: [...input.truncatedFields] }
      : {}),
    untrusted: [...input.untrusted],
    ...(input.budget ? { budget: input.budget } : {}),
  };
}

type CliOutputStream = 'stdout' | 'stderr';
type CliStyle = keyof Omit<typeof ANSI, 'reset'>;

/**
 * Explicit CLI choice wins. In auto mode, NO_COLOR disables styling and the
 * selected destination must report terminal color support. JSON is handled by
 * the caller and never reaches this formatter.
 */
export function shouldUseColor(
  io: CliIo,
  mode: CliColorMode = 'auto',
  stream: CliOutputStream
): boolean {
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  if (io.getEnvironmentValue('NO_COLOR') !== undefined) return false;
  return stream === 'stdout' ? io.stdoutSupportsColor : io.stderrSupportsColor;
}

export function styleCliText(
  io: CliIo,
  mode: CliColorMode | undefined,
  stream: CliOutputStream,
  style: CliStyle,
  text: string
): string {
  if (!shouldUseColor(io, mode, stream)) return text;
  return `${ANSI[style]}${text}${ANSI.reset}`;
}

/**
 * Emit the cross-command failure contract. JSON retains the established
 * `{ ok, reason, detail }` keys; plain mode uses one grep-friendly shape.
 */
export function emitCliFailure(io: CliIo, options: CliOutputOptions, failure: CliFailure): void {
  if (options.json) {
    io.writeStdout(
      `${JSON.stringify({ ok: false, ...(failure.extra ?? {}), reason: failure.reason, detail: failure.detail })}\n`
    );
    return;
  }
  if (options.quiet) return;

  const label = styleCliText(io, options.color, 'stderr', 'bold', failure.label);
  const marker = styleCliText(io, options.color, 'stderr', 'red', `error[${failure.reason}]`);
  io.writeStderr(`${label}: ${marker}: ${neutralizeControlCharacters(failure.detail)}\n`);
}

/** Color only headings/labels; never mutate examples or command payloads. */
export function renderCliHelp(io: CliIo, mode: CliColorMode | undefined, helpText: string): string {
  if (!shouldUseColor(io, mode, 'stdout')) return helpText;
  const lines = helpText.split('\n');
  return lines
    .map((line, index) => {
      if (index === 0) return styleCliText(io, mode, 'stdout', 'cyan', line);
      if (/^(Usage|Commands|Flags|Exit codes|Examples):$/u.test(line)) {
        return styleCliText(io, mode, 'stdout', 'bold', line);
      }
      return line;
    })
    .join('\n');
}

export function renderCliSuccess(io: CliIo, mode: CliColorMode | undefined, text: string): string {
  return styleCliText(io, mode, 'stdout', 'green', text);
}

export function renderCliNotice(
  io: CliIo,
  mode: CliColorMode | undefined,
  text: string,
  tone: 'success' | 'warning' = 'warning'
): string {
  return styleCliText(
    io,
    mode,
    'stderr',
    tone === 'success' ? 'green' : 'yellow',
    neutralizeControlCharacters(text)
  );
}

/**
 * Shows untrusted text inertly: every C0/C1 control character except newline
 * and tab becomes a visible \xNN escape, so it cannot move the cursor, rewrite
 * earlier lines or send terminal commands.
 */
export function neutralizeControlCharacters(text: string): string {
  let result = '';
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const control =
      (code <= 0x1f && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    result += control ? `\\x${code.toString(16).padStart(2, '0')}` : character;
  }
  return result;
}
