// SPDX-License-Identifier: MIT
/**
 * `lingua http run <file.json> [<file.json> ...] [flags]`
 *
 * Executes committed `.lingua/http/*.json` request contracts using the shared
 * Node SSRF-guarded HTTP proxy (`src/node/httpProxy.ts`), evaluates assertions
 * and capture rules, scrubs secrets from every emitted field, and returns
 * semantic exit codes:
 *   - `0` — all requests completed and every assertion passed (or 2xx/3xx with no assertions).
 *   - `1` — invalid arguments/file/env or unresolved/blank secret `{{variables}}` (before network).
 *   - `2` — transport error, timeout, or 4xx/5xx when no assertions were declared.
 *   - `3` — target blocked by private-host SSRF policy (loopback is allowed by default only
 *           for loopback-originating requests; link-local, cloud metadata, and RFC 1918 require
 *           `--allow-private-hosts`).
 *   - `5` — at least one assertion failed.
 */

import path from 'node:path';
import { executeHttpProxyRequest, type HttpProxyOptions } from '../../node/httpProxy';
import {
  collectSecretResolvedValues,
  findUnresolvedVariables,
  interpolateRequest,
  layeredEnvironment,
  looksSecret,
  looksSecretValue,
  maskSecretsForCapsule,
  maskSecretValuesInResponse,
  maskSecretValuesInText,
  parseExportedHttpEnvironment,
  referencedVariables,
  type HttpEnvironmentV1,
  type HttpEnvVariableV1,
} from '../../shared/httpEnvironment';
import { MIN_CAPTURED_SECRET_CHARS } from '../../shared/httpPersistedSecrets';
import { runAssertions } from '../../shared/httpWorkspaceAssertions';
import { applyCaptureRules } from '../../shared/httpWorkspaceCaptures';
import {
  MAX_RESPONSE_BODY_BYTES,
  utf8ByteLength,
  type HttpAssertionResult,
  type HttpRequestAuth,
  type HttpRequestV1,
  type HttpResponseHeader,
  type HttpResponseTiming,
} from '../../shared/httpWorkspaceSchema';
import {
  isSensitiveHttpHeaderName,
  parseProjectHttpRequestWithDiagnostics,
  redactUrlSecretsForShare,
} from '../../shared/projectLinguaSync';
import type { CliColorMode } from '../commandModel';
import { CLI_EXIT_CODES, type CliExitCode } from '../exit-codes';
import type { CliIo } from '../io';
import {
  emitCliFailure,
  neutralizeControlCharacters,
  renderCliNotice,
  renderCliSuccess,
} from '../presentation';

/** Default response body ceiling emitted to stdout/JSON so agent contexts stay bounded. */
export const DEFAULT_HTTP_RUN_MAX_BODY_BYTES = 64 * 1024;

export interface HttpRunArgs {
  readonly files: ReadonlyArray<string>;
  readonly envFile?: string;
  readonly varFromEnv: ReadonlyArray<string>;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly allowPrivateHosts: boolean;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly color?: CliColorMode;
}

export interface HttpRunDeps {
  readonly executeRequest?: typeof executeHttpProxyRequest;
  readonly proxyOptions?: Pick<HttpProxyOptions, 'lookupImpl' | 'fetchImpl'>;
}

export interface HttpRunCaptureOutput {
  readonly targetVariable: string;
  readonly value: string;
  readonly masked: boolean;
}

export interface HttpRunFileResult {
  readonly path: string;
  readonly ok: boolean;
  readonly exitCode: CliExitCode;
  readonly reason?: string;
  readonly detail?: string;
  readonly request?: HttpRequestV1;
  readonly response?: {
    readonly status: number;
    readonly statusText: string;
    readonly headers: ReadonlyArray<HttpResponseHeader>;
    readonly body: string;
    readonly bodyTruncated: boolean;
    readonly bodyBytes: number;
    readonly durationMs: number;
    readonly timing?: HttpResponseTiming;
  };
  readonly assertions?: ReadonlyArray<HttpAssertionResult>;
  readonly captures?: ReadonlyArray<HttpRunCaptureOutput>;
}

const TEMPLATE_TOKEN_RE = /\{\{[A-Za-z_][A-Za-z0-9_.-]*\}\}/u;

function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(input, 'utf8');
  if (buf.byteLength <= maxBytes) return { text: input, truncated: false };
  if (maxBytes <= 0) return { text: '', truncated: buf.byteLength > 0 };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function isSsrfBlockedMessage(message: string | undefined): boolean {
  return typeof message === 'string' && message.startsWith('Blocked request to ');
}

function shouldMaskCapture(
  targetVariable: string,
  value: string,
  source: string,
  sourcePath: string,
  secretVariableKeys: ReadonlySet<string>
): boolean {
  if (secretVariableKeys.has(targetVariable)) return true;
  if (looksSecret(targetVariable)) return true;
  if (source === 'header' && isSensitiveHttpHeaderName(sourcePath)) return true;
  return looksSecretValue(value);
}

function hasTemplatePlaceholder(value: string): boolean {
  return TEMPLATE_TOKEN_RE.test(value);
}

function redactLiteralAuth(auth: HttpRequestAuth | undefined): HttpRequestAuth | undefined {
  if (!auth || auth.kind === 'none') return auth;
  if (auth.kind === 'bearer') {
    return {
      ...auth,
      token: auth.token && !hasTemplatePlaceholder(auth.token) ? '' : auth.token,
    };
  }
  if (auth.kind === 'basic') {
    return {
      ...auth,
      password: auth.password && !hasTemplatePlaceholder(auth.password) ? '' : auth.password,
    };
  }
  return {
    ...auth,
    apiKeyValue:
      auth.apiKeyValue && !hasTemplatePlaceholder(auth.apiKeyValue) ? '' : auth.apiKeyValue,
  };
}

function collectRequestLiteralSecrets(request: HttpRequestV1): string[] {
  const values: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || hasTemplatePlaceholder(trimmed)) return;
    values.push(trimmed);
  };
  if (request.auth && request.auth.kind !== 'none') {
    push(request.auth.token);
    push(request.auth.password);
    push(request.auth.apiKeyValue);
  }
  for (const header of request.headers) {
    if (isSensitiveHttpHeaderName(header.name)) {
      push(header.value);
      const bearerMatch = /^Bearer\s+(.+)$/iu.exec(header.value.trim());
      if (bearerMatch?.[1]) push(bearerMatch[1]);
    }
  }
  for (const variable of request.variables ?? []) {
    if (variable.secret || looksSecret(variable.key) || looksSecretValue(variable.value)) {
      push(variable.value);
    }
  }
  return values;
}

/**
 * Produce a safe echo of the request: resolve non-secret vars, preserve secret
 * `{{key}}` placeholders, and redact any literal secrets embedded in the file.
 */
function sanitizeRequestForEcho(
  request: HttpRequestV1,
  env: HttpEnvironmentV1 | null
): HttpRequestV1 {
  const masked = maskSecretsForCapsule(request, env);
  return {
    ...masked,
    url: redactUrlSecretsForShare(masked.url),
    headers: masked.headers.map((header) =>
      isSensitiveHttpHeaderName(header.name) &&
      header.value.length > 0 &&
      !hasTemplatePlaceholder(header.value)
        ? { ...header, value: '' }
        : header
    ),
    ...(masked.auth !== undefined ? { auth: redactLiteralAuth(masked.auth) } : {}),
    ...(masked.variables !== undefined
      ? {
          variables: masked.variables.map((variable) =>
            variable.secret ||
            looksSecret(variable.key) ||
            looksSecretValue(variable.value)
              ? { ...variable, value: '' }
              : variable
          ),
        }
      : {}),
  };
}

function buildEffectiveEnvironment(
  baseEnv: HttpEnvironmentV1 | null,
  varFromEnvRows: ReadonlyArray<HttpEnvVariableV1>,
  requestVariables: ReadonlyArray<HttpEnvVariableV1>
): { env: HttpEnvironmentV1 | null; secretKeys: Set<string>; blankSecretKeys: Set<string> } {
  const lowerNonEmptyKeys = new Set<string>();
  for (const variable of baseEnv?.variables ?? []) {
    if (variable.value.length > 0) lowerNonEmptyKeys.add(variable.key);
  }
  for (const variable of varFromEnvRows) {
    if (variable.value.length > 0) lowerNonEmptyKeys.add(variable.key);
  }

  // Drop blank secret placeholders from requestVariables when any lower layer
  // supplies a value, and put --var-from-env at highest precedence so CLI env
  // bindings always win over file defaults.
  const effectiveRequestVars = [
    ...requestVariables.filter(
      (variable) => !(variable.secret && variable.value === '' && lowerNonEmptyKeys.has(variable.key))
    ),
    ...varFromEnvRows,
  ];

  const env = layeredEnvironment({
    collection: [],
    environment: baseEnv,
    request: effectiveRequestVars,
  });

  // Track final winning variable per key so we know which secret keys remain blank.
  const finalByKey = new Map<string, HttpEnvVariableV1>();
  for (const variable of env?.variables ?? []) {
    finalByKey.set(variable.key, variable);
  }
  const secretKeys = new Set<string>(varFromEnvRows.map((row) => row.key));
  const blankSecretKeys = new Set<string>();
  for (const [key, variable] of finalByKey.entries()) {
    if (variable.secret || looksSecret(key)) {
      secretKeys.add(key);
    }
    if (variable.secret && variable.value.length === 0) {
      blankSecretKeys.add(key);
    }
  }
  return { env, secretKeys, blankSecretKeys };
}

function worstExitCode(codes: ReadonlyArray<CliExitCode>): CliExitCode {
  if (codes.includes(CLI_EXIT_CODES.userInputError)) return CLI_EXIT_CODES.userInputError;
  if (codes.includes(CLI_EXIT_CODES.unsupportedCapability)) {
    return CLI_EXIT_CODES.unsupportedCapability;
  }
  if (codes.includes(CLI_EXIT_CODES.runtimeError)) return CLI_EXIT_CODES.runtimeError;
  if (codes.includes(CLI_EXIT_CODES.verificationFailed)) return CLI_EXIT_CODES.verificationFailed;
  return CLI_EXIT_CODES.ok;
}

export async function runHttpRunCommand(
  args: HttpRunArgs,
  io: CliIo,
  deps: HttpRunDeps = {}
): Promise<CliExitCode> {
  const maxBodyBytes = args.maxBodyBytes ?? DEFAULT_HTTP_RUN_MAX_BODY_BYTES;
  const execute = deps.executeRequest ?? executeHttpProxyRequest;

  // 1. Load optional exported environment file.
  let baseEnv: HttpEnvironmentV1 | null = null;
  if (args.envFile !== undefined) {
    let rawEnv: string;
    try {
      rawEnv = await io.readFile(args.envFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      emitCliFailure(io, args, {
        label: 'lingua http run',
        reason: 'environment-read-failed',
        detail: `Failed to read --env "${args.envFile}": ${detail}`,
      });
      return CLI_EXIT_CODES.userInputError;
    }
    baseEnv = parseExportedHttpEnvironment(rawEnv);
    if (!baseEnv) {
      emitCliFailure(io, args, {
        label: 'lingua http run',
        reason: 'invalid-environment',
        detail: `Environment file "${args.envFile}" is not a valid Lingua exported environment.`,
      });
      return CLI_EXIT_CODES.userInputError;
    }
  }

  // 2. Read requested secret/config variables from process environment (never argv values).
  const varFromEnvRows: HttpEnvVariableV1[] = [];
  const seenVarNames = new Set<string>();
  for (const name of args.varFromEnv) {
    if (seenVarNames.has(name)) continue;
    seenVarNames.add(name);
    const value = io.getEnvironmentValue(name);
    if (value === undefined) {
      emitCliFailure(io, args, {
        label: 'lingua http run',
        reason: 'missing-env-var',
        detail: `Environment variable "${name}" requested by --var-from-env is not set.`,
      });
      return CLI_EXIT_CODES.userInputError;
    }
    varFromEnvRows.push({ id: `env:${name}`, key: name, value, secret: true });
  }

  // 3. Execute each request file independently.
  const results: HttpRunFileResult[] = [];

  for (const filePath of args.files) {
    let raw: string;
    try {
      raw = await io.readFile(filePath);
    } catch (error) {
      results.push({
        path: filePath,
        ok: false,
        exitCode: CLI_EXIT_CODES.userInputError,
        reason: 'file-read-failed',
        detail: `Failed to read "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    const fallback = path.basename(filePath).replace(/\.json$/i, '') || 'request';
    const parsed = parseProjectHttpRequestWithDiagnostics(raw, fallback, () => crypto.randomUUID());
    if (!parsed.request) {
      results.push({
        path: filePath,
        ok: false,
        exitCode: CLI_EXIT_CODES.userInputError,
        reason: 'invalid-http-request',
        detail: parsed.error ?? `Invalid HTTP request file "${filePath}".`,
      });
      continue;
    }
    if (parsed.dropped.length > 0) {
      results.push({
        path: filePath,
        ok: false,
        exitCode: CLI_EXIT_CODES.userInputError,
        reason: 'degraded-http-request',
        detail: `HTTP request "${filePath}" has invalid optional fields: ${parsed.dropped.join(', ')}.`,
      });
      continue;
    }

    const { env, secretKeys, blankSecretKeys } = buildEffectiveEnvironment(
      baseEnv,
      varFromEnvRows,
      parsed.request.variables ?? []
    );

    const maskedRequest = sanitizeRequestForEcho(parsed.request, env);
    const unresolved = findUnresolvedVariables(parsed.request, env);
    const blankSecrets = referencedVariables(parsed.request).filter((key) =>
      blankSecretKeys.has(key)
    );
    const missing = [...new Set([...unresolved, ...blankSecrets])];
    if (missing.length > 0) {
      results.push({
        path: filePath,
        ok: false,
        exitCode: CLI_EXIT_CODES.userInputError,
        reason: 'unresolved-variables',
        detail: `Unresolved variables: ${missing.join(', ')}. Supply them with --env or --var-from-env.`,
        request: maskedRequest,
      });
      continue;
    }

    const secretValues = [
      ...new Set([
        ...collectSecretResolvedValues(env),
        ...collectRequestLiteralSecrets(parsed.request),
      ]),
    ];

    const interpolated = interpolateRequest(parsed.request, env);
    const outbound: HttpRequestV1 =
      args.timeoutMs !== undefined ? { ...interpolated, timeoutMs: args.timeoutMs } : interpolated;

    const rawResponse = await execute(outbound, {
      allowLoopback: true,
      allowPrivateHosts: args.allowPrivateHosts,
      maxResponseBodyBytes: MAX_RESPONSE_BODY_BYTES,
      ...deps.proxyOptions,
    });

    // Transport/network/SSRF failures have status 0; real HTTP responses (including
    // 4xx, 5xx, and too-large) continue so contracts can assert status codes and headers.
    if (rawResponse.status === 0) {
      const blocked =
        rawResponse.kind === 'network-error' && isSsrfBlockedMessage(rawResponse.errorMessage);
      const rawDetail =
        rawResponse.errorMessage ?? `HTTP request failed (${rawResponse.kind}).`;
      results.push({
        path: filePath,
        ok: false,
        exitCode: blocked ? CLI_EXIT_CODES.unsupportedCapability : CLI_EXIT_CODES.runtimeError,
        reason: blocked ? 'private-host-blocked' : rawResponse.kind,
        detail: maskSecretValuesInText(rawDetail, secretValues),
        request: maskedRequest,
      });
      continue;
    }

    // Evaluate assertions and captures on the RAW response before scrubbing emitted output.
    const rawAssertions = runAssertions(rawResponse, parsed.request.assertions ?? []);
    const rawCaptures = applyCaptureRules(rawResponse, parsed.request.captures ?? []);
    const maskedCaptureValues: string[] = [];
    const captures: HttpRunCaptureOutput[] = rawCaptures.map((write) => {
      const masked = shouldMaskCapture(
        write.targetVariable,
        write.value,
        write.rule.source,
        write.rule.path,
        secretKeys
      );
      if (masked && write.value.length > 0) maskedCaptureValues.push(write.value);
      return {
        targetVariable: write.targetVariable,
        value: masked ? '[REDACTED]' : write.value,
        masked,
      };
    });

    const allSecretValues = [...new Set([...secretValues, ...maskedCaptureValues])];
    const scrubbedResponse = maskSecretValuesInResponse(rawResponse, allSecretValues);
    const assertions: HttpAssertionResult[] = rawAssertions.map((item) => ({
      ...item,
      actual:
        item.actual !== null ? maskSecretValuesInText(item.actual, allSecretValues) : null,
    }));

    // A capture equal to a masked one is that secret. Inside longer text, short masked values
    // are flags and counts that would garble ids.
    const maskedCaptureForms = new Set(
      maskedCaptureValues.map((value) => value.trim()).filter((value) => value.length > 0)
    );
    const captureSecretValues = [
      ...secretValues,
      ...maskedCaptureValues.filter((value) => value.trim().length >= MIN_CAPTURED_SECRET_CHARS),
    ];
    // A capture not masked by name can still hold an echoed secret.
    const scrubbedCaptures = captures.map((capture) => {
      if (capture.masked) return capture;
      if (maskedCaptureForms.has(capture.value.trim())) {
        return { ...capture, value: '[REDACTED]', masked: true };
      }
      const value = maskSecretValuesInText(capture.value, captureSecretValues);
      return value === capture.value ? capture : { ...capture, value, masked: true };
    });

    const bodyBytes = Math.max(scrubbedResponse.sizeBytes, utf8ByteLength(scrubbedResponse.body));
    const bounded = truncateUtf8(scrubbedResponse.body, maxBodyBytes);
    const bodyTruncated = scrubbedResponse.tooLarge || bounded.truncated;

    const failedAssertions = assertions.filter((item) => !item.pass).length;
    const hasAssertions = assertions.length > 0;
    const isHttpSuccessStatus =
      scrubbedResponse.status >= 200 && scrubbedResponse.status < 400;

    let fileOk: boolean;
    let fileExitCode: CliExitCode;
    let failureMeta: { reason: string; detail: string } | undefined;
    if (hasAssertions) {
      fileOk = failedAssertions === 0;
      fileExitCode = fileOk ? CLI_EXIT_CODES.ok : CLI_EXIT_CODES.verificationFailed;
      if (!fileOk) {
        failureMeta = {
          reason: 'assertions-failed',
          detail: `${failedAssertions} of ${assertions.length} assertion(s) failed.`,
        };
      }
    } else {
      fileOk = isHttpSuccessStatus;
      fileExitCode = fileOk ? CLI_EXIT_CODES.ok : CLI_EXIT_CODES.runtimeError;
      if (!fileOk) {
        failureMeta = {
          reason: 'http-error-status',
          detail: `HTTP ${scrubbedResponse.status} ${scrubbedResponse.statusText}`.trim(),
        };
      }
    }

    results.push({
      path: filePath,
      ok: fileOk,
      exitCode: fileExitCode,
      ...(failureMeta ?? {}),
      request: maskedRequest,
      response: {
        status: scrubbedResponse.status,
        statusText: scrubbedResponse.statusText,
        headers: scrubbedResponse.headers,
        body: bounded.text,
        bodyTruncated,
        bodyBytes,
        durationMs: scrubbedResponse.durationMs,
        ...(scrubbedResponse.timing !== undefined ? { timing: scrubbedResponse.timing } : {}),
      },
      assertions,
      captures: scrubbedCaptures,
    });
  }

  const exitCode = worstExitCode(results.map((result) => result.exitCode));
  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  const ok = exitCode === CLI_EXIT_CODES.ok;

  if (args.json) {
    io.writeStdout(
      `${JSON.stringify(
        {
          ok,
          summary: { total: results.length, passed, failed },
          results,
        },
        null,
        2
      )}\n`
    );
    return exitCode;
  }

  if (!args.quiet) {
    for (const result of results) {
      const safePath = neutralizeControlCharacters(result.path);
      if (result.ok && result.response) {
        const assertionSummary =
          result.assertions && result.assertions.length > 0
            ? ` (${result.assertions.length}/${result.assertions.length} assertions passed)`
            : '';
        io.writeStdout(
          `${renderCliSuccess(io, args.color, 'PASS')} ${safePath} — ${result.response.status} ${neutralizeControlCharacters(result.response.statusText)} (${result.response.durationMs} ms)${assertionSummary}\n`
        );
        if (result.response.body.length > 0) {
          io.writeStdout(`${neutralizeControlCharacters(result.response.body)}\n`);
        }
      } else {
        const statusPart = result.response ? ` — HTTP ${result.response.status}` : '';
        const detailPart = result.detail ? `: ${neutralizeControlCharacters(result.detail)}` : '';
        io.writeStderr(
          `${renderCliNotice(io, args.color, 'FAIL')} ${safePath}${statusPart}${detailPart}\n`
        );
      }
    }
  }

  return exitCode;
}
