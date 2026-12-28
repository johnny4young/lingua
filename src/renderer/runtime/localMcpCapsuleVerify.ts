import {
  MAX_CAPSULE_ERROR_CHARS,
  MAX_CAPSULE_STRUCTURED_ITEMS,
  MAX_CAPSULE_STRUCTURED_JSON_BYTES,
  measureCapsuleJsonBytes,
  type LocalMcpCapsuleVerifyRequest,
  type LocalMcpCapsuleVerifyResponse,
} from '../../shared/localMcp';
import { MAX_STREAM_BYTES } from '../../shared/runCapsule';
import { truncateUtf8, utf8ByteLength } from '../../shared/utf8';
import { JavaScriptRunner } from '../runners/javascript';
import { PythonRunner } from '../runners/python';
import { TypeScriptRunner } from '../runners/typescript';
import type { ExecutionContext, ExecutionResult } from '../types/execution';
import { collectRichOutputs, joinConsoleEntries } from '../utils/capsuleOutput';
import { primaryExecutionError } from '../utils/executionOutcome';
import { toLineResults } from '../utils/executionPresentation';

type SandboxRunner = JavaScriptRunner | TypeScriptRunner | PythonRunner;

const activeRunners = new Map<string, SandboxRunner>();
const cancelledRuns = new Set<string>();

function createSandboxRunner(language: LocalMcpCapsuleVerifyRequest['language']): SandboxRunner {
  if (language === 'javascript') return new JavaScriptRunner();
  if (language === 'typescript') return new TypeScriptRunner();
  return new PythonRunner(true);
}

function mapStatus(result: ExecutionResult): LocalMcpCapsuleVerifyResponse['status'] {
  if (result.kind === 'timeout') return 'timeout';
  if (result.kind === 'stopped') return 'stopped';
  if (result.kind === 'error' || result.error) return 'error';
  return 'success';
}

function capStream(text: string): { value: string; truncated: boolean } {
  if (utf8ByteLength(text) <= MAX_STREAM_BYTES) return { value: text, truncated: false };
  return { value: truncateUtf8(text, MAX_STREAM_BYTES), truncated: true };
}

function capErrorMessage(message: string | undefined): string | undefined {
  if (!message) return undefined;
  if (message.length <= MAX_CAPSULE_ERROR_CHARS) return message;
  let end = MAX_CAPSULE_ERROR_CHARS;
  const code = message.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return message.slice(0, end);
}

function capStructuredArray<T>(items: readonly T[]): { items: T[]; truncated: boolean } {
  const kept: T[] = [];
  let bytes = 2;
  for (const item of items) {
    if (kept.length >= MAX_CAPSULE_STRUCTURED_ITEMS) {
      return { items: kept, truncated: true };
    }
    const remaining = MAX_CAPSULE_STRUCTURED_JSON_BYTES - bytes - 1;
    if (remaining < 0) {
      return { items: kept, truncated: true };
    }
    const itemBytes = measureCapsuleJsonBytes(item, remaining, 1);
    if (itemBytes === null) {
      return { items: kept, truncated: true };
    }
    bytes += 1 + itemBytes;
    kept.push(item);
  }
  return { items: kept, truncated: false };
}

/** Cancels an in-flight local MCP sandbox verification by stopping its dedicated runner. */
export function cancelCapsuleVerifyInSandbox(runId: string): void {
  cancelledRuns.add(runId);
  const runner = activeRunners.get(runId);
  if (runner) {
    activeRunners.delete(runId);
    runner.stop();
  }
}

/**
 * Executes a confirmed capsule verification in an isolated, no-network WASM/Worker
 * runner without touching editor, result, console, or history stores.
 */
export async function verifyCapsuleInSandbox(
  request: LocalMcpCapsuleVerifyRequest
): Promise<LocalMcpCapsuleVerifyResponse> {
  const runtime: LocalMcpCapsuleVerifyResponse['runtime'] =
    request.language === 'python' ? 'pyodide' : 'web-worker';
  const started = performance.now();

  if (cancelledRuns.has(request.runId)) {
    cancelledRuns.delete(request.runId);
    return {
      runId: request.runId,
      status: 'stopped',
      stdout: '',
      stderr: '',
      lineResults: [],
      richOutputs: [],
      durationMs: 0,
      runtime,
    };
  }

  const runner = createSandboxRunner(request.language);
  activeRunners.set(request.runId, runner);

  const context: ExecutionContext = {
    language: request.language,
    timeout: request.timeoutMs,
    blockNetwork: true,
    ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
  };

  try {
    await runner.init();
    if (cancelledRuns.has(request.runId)) {
      return {
        runId: request.runId,
        status: 'stopped',
        stdout: '',
        stderr: '',
        lineResults: [],
        richOutputs: [],
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        runtime,
      };
    }

    const result = await runner.execute(request.source, context);
    const lineTerminated = request.language === 'javascript' || request.language === 'typescript';
    const rawStdout =
      result.stdout.length > 0 ? joinConsoleEntries(result.stdout, lineTerminated) : '';
    const rawStderr =
      result.stderr.length > 0 ? joinConsoleEntries(result.stderr, lineTerminated) : '';
    const stdout = capStream(rawStdout);
    const stderr = capStream(rawStderr);
    const lineResults = capStructuredArray(toLineResults(result, request.source));
    const richOutputs = capStructuredArray(collectRichOutputs(result) ?? []);
    const errorMessage = capErrorMessage(primaryExecutionError(result)?.message);
    const truncated =
      stdout.truncated || stderr.truncated || lineResults.truncated || richOutputs.truncated;

    return {
      runId: request.runId,
      status: cancelledRuns.has(request.runId) ? 'stopped' : mapStatus(result),
      stdout: stdout.value,
      stderr: stderr.value,
      lineResults: lineResults.items,
      richOutputs: richOutputs.items,
      durationMs: Math.max(0, Math.round(result.executionTime ?? performance.now() - started)),
      runtime,
      ...(errorMessage ? { errorMessage } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    const errorMessage = capErrorMessage(error instanceof Error ? error.message : String(error));
    return {
      runId: request.runId,
      status: cancelledRuns.has(request.runId) ? 'stopped' : 'error',
      stdout: '',
      stderr: '',
      lineResults: [],
      richOutputs: [],
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      runtime,
      ...(errorMessage ? { errorMessage } : {}),
    };
  } finally {
    activeRunners.delete(request.runId);
    cancelledRuns.delete(request.runId);
    runner.stop();
  }
}
