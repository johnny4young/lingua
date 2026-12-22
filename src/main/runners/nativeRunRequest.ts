/**
 * Wire validation and option normalization shared by native runner and debugger
 * IPC handlers. Strict boolean guards (`isStringRecord`, `isNativeRunId`) reject
 * malformed requests outright (used by Go/Rust compilers); normalizers coerce
 * optional runner payloads (`normalizeStringMap`, `normalizeRunId`,
 * `normalizeBoundedEnvMap`, `normalizeNativeMessages`).
 */

import type { NativeRunnerMessages } from '../../shared/nativeRuntimeTypes';

const MAX_DEBUGGER_ENV_VARS = 100;
const MAX_DEBUGGER_ENV_KEY_LENGTH = 128;
const MAX_DEBUGGER_ENV_VALUE_LENGTH = 32_768;
const VALID_DEBUGGER_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export const DEFAULT_COMPILE_TRUNCATION_MARKER = '\n[Compile output truncated]';
const DEFAULT_STDOUT_TRUNCATION_MARKER = '\n[stdout truncated]';
const DEFAULT_STDERR_TRUNCATION_MARKER = '\n[stderr truncated]';

const MIN_NATIVE_TIMEOUT_MS = 100;
/** Matches the `extended` runtime timeout preset. */
const MAX_NATIVE_TIMEOUT_MS = 5 * 60 * 1000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every(entry => typeof entry === 'string')
  );
}

/** Rejects non-strings, whitespace-only values, and raw lengths above 128 (without trimming). */
export function isNativeRunId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}

/** Extracts string entries for native runners; downstream `buildNativeRunnerEnv` enforces env policy. */
export function normalizeStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

/** Extracts identifier-safe, length- and count-bounded env vars for native debuggers. */
export function normalizeBoundedEnvMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  let accepted = 0;
  for (const [key, candidate] of Object.entries(value)) {
    if (accepted >= MAX_DEBUGGER_ENV_VARS) break;
    if (
      typeof candidate !== 'string' ||
      key.length === 0 ||
      key.length > MAX_DEBUGGER_ENV_KEY_LENGTH ||
      !VALID_DEBUGGER_ENV_KEY.test(key)
    ) {
      continue;
    }
    result[key] = candidate.slice(0, MAX_DEBUGGER_ENV_VALUE_LENGTH);
    accepted += 1;
  }
  return accepted > 0 ? result : undefined;
}

/** Extracts runtime stdout/stderr truncation labels for interpreted runners (omits compileOutputTruncated). */
export function normalizeNativeMessages(value: unknown): NativeRunnerMessages | undefined {
  if (!isRecord(value)) return undefined;
  return {
    ...(typeof value.stdoutTruncated === 'string'
      ? { stdoutTruncated: value.stdoutTruncated }
      : {}),
    ...(typeof value.stderrTruncated === 'string'
      ? { stderrTruncated: value.stderrTruncated }
      : {}),
  };
}

/** Trims a run id and accepts lengths in 1..128 (unlike `isNativeRunId`, which validates raw length). */
export function normalizeRunId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return undefined;
  return trimmed;
}

export function clampNativeTimeout(timeoutMs: number | undefined, defaultMs: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) return defaultMs;
  return Math.min(Math.max(Math.floor(timeoutMs), MIN_NATIVE_TIMEOUT_MS), MAX_NATIVE_TIMEOUT_MS);
}

export function nativeTruncationMarkers(messages?: NativeRunnerMessages): {
  compile: string;
  stdout: string;
  stderr: string;
} {
  return {
    compile: messages?.compileOutputTruncated
      ? `\n${messages.compileOutputTruncated}`
      : DEFAULT_COMPILE_TRUNCATION_MARKER,
    stdout: messages?.stdoutTruncated
      ? `\n${messages.stdoutTruncated}`
      : DEFAULT_STDOUT_TRUNCATION_MARKER,
    stderr: messages?.stderrTruncated
      ? `\n${messages.stderrTruncated}`
      : DEFAULT_STDERR_TRUNCATION_MARKER,
  };
}
