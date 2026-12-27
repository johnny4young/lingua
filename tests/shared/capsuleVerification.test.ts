import { describe, expect, it } from 'vitest';
import { buildRunCapsule, MAX_STREAM_BYTES, type RunCapsuleV1 } from '../../src/shared/runCapsule';
import {
  capsuleStrictVerificationRefusal,
  capsuleWasmVerificationRefusal,
  compareCapsuleWasmOutput,
  sandboxTargetForCapsule,
} from '../../src/shared/capsuleVerification';

async function makeCapsule(overrides?: {
  language?: string;
  runtimeMode?: string;
  runtime?: string;
  platform?: 'web' | 'desktop';
  status?: RunCapsuleV1['result']['status'];
  stdout?: string;
  stderr?: string;
  lineResults?: unknown[];
  richOutputs?: unknown[];
  args?: string[];
  stdin?: string;
  omittedFields?: string[];
  source?: string;
}): Promise<RunCapsuleV1> {
  const capsule = await buildRunCapsule({
    appVersion: '2.8.0-test',
    tab: {
      name: 'demo.js',
      language: overrides?.language ?? 'javascript',
      runtimeMode: overrides?.runtimeMode ?? 'worker',
      workflowMode: 'run',
    },
    source: { content: overrides?.source ?? 'console.log("hi");' },
    input: {
      ...(overrides?.stdin !== undefined ? { stdin: overrides.stdin } : {}),
      ...(overrides?.args !== undefined ? { args: overrides.args } : {}),
    },
    result: {
      status: overrides?.status ?? 'success',
      durationMs: 12,
      ...(overrides?.stdout !== undefined ? { stdout: overrides.stdout } : {}),
      ...(overrides?.stderr !== undefined ? { stderr: overrides.stderr } : {}),
      ...(overrides?.lineResults !== undefined ? { lineResults: overrides.lineResults } : {}),
      ...(overrides?.richOutputs !== undefined ? { richOutputs: overrides.richOutputs } : {}),
    },
    environment: {
      platform: overrides?.platform ?? 'desktop',
      runner: overrides?.language ?? 'javascript',
      ...(overrides?.runtime !== undefined ? { runtime: overrides.runtime } : {}),
    },
  });
  if (overrides?.omittedFields) {
    return {
      ...capsule,
      privacy: {
        ...capsule.privacy,
        omittedFields: overrides.omittedFields,
      },
    };
  }
  return capsule;
}

describe('capsule WASM verification target and refusal gate', () => {
  it('resolves sandbox targets for web-worker JS/TS and pyodide Python', async () => {
    const js = await makeCapsule({ language: 'javascript', runtime: 'web-worker' });
    const ts = await makeCapsule({ language: 'typescript', runtime: 'web-worker' });
    const py = await makeCapsule({ language: 'python', runtime: 'pyodide' });

    expect(sandboxTargetForCapsule(js)).toEqual({ language: 'javascript', runtime: 'web-worker' });
    expect(sandboxTargetForCapsule(ts)).toEqual({ language: 'typescript', runtime: 'web-worker' });
    expect(sandboxTargetForCapsule(py)).toEqual({ language: 'python', runtime: 'pyodide' });
    expect(capsuleWasmVerificationRefusal(js)).toBeNull();
    expect(capsuleWasmVerificationRefusal(ts)).toBeNull();
    expect(capsuleWasmVerificationRefusal(py)).toBeNull();
  });

  it('fails closed on unknown future runtimes, host-native runtimes, and browser-preview', async () => {
    const unknownRuntime = await makeCapsule({
      language: 'javascript',
      runtime: 'future-sandbox-v9',
    });
    expect(sandboxTargetForCapsule(unknownRuntime)).toBeNull();
    expect(capsuleWasmVerificationRefusal(unknownRuntime)).toBe('unsupported-sandbox-runtime');

    for (const runtime of ['node', 'deno', 'bun', 'go-wasm', 'ruby-wasm', 'local-process']) {
      const cap = await makeCapsule({
        language: runtime === 'go-wasm' ? 'go' : runtime === 'ruby-wasm' ? 'ruby' : 'javascript',
        runtime,
      });
      expect(sandboxTargetForCapsule(cap)).toBeNull();
      expect(capsuleWasmVerificationRefusal(cap)).toBe('unsupported-sandbox-runtime');
    }

    const preview = await makeCapsule({
      language: 'javascript',
      runtimeMode: 'browser-preview',
      runtime: 'browser-preview',
    });
    expect(capsuleWasmVerificationRefusal(preview)).toBe('unsupported-runtime-mode');
  });

  it('refuses non-empty input.args across all WASM targets (JS, TS, Python)', async () => {
    for (const [language, runtime] of [
      ['javascript', 'web-worker'],
      ['typescript', 'web-worker'],
      ['python', 'pyodide'],
    ] as const) {
      const cap = await makeCapsule({ language, runtime, args: ['--flag'] });
      expect(capsuleWasmVerificationRefusal(cap)).toBe('unsupported-sandbox-input');
    }
  });

  it('refuses non-success baselines, omitted required fields, and oversized streams', async () => {
    const errCap = await makeCapsule({ status: 'error', runtime: 'web-worker' });
    expect(capsuleWasmVerificationRefusal(errCap)).toBe('unsupported-baseline-status');

    const omitted = await makeCapsule({
      runtime: 'web-worker',
      omittedFields: ['result.stdout'],
    });
    expect(capsuleWasmVerificationRefusal(omitted)).toBe('incomplete-baseline');

    const oversized = await makeCapsule({
      runtime: 'web-worker',
      stdout: 'a'.repeat(MAX_STREAM_BYTES + 1),
    });
    expect(capsuleWasmVerificationRefusal(oversized)).toBe('incomplete-baseline');
  });

  it('preserves CLI strict refusal behavior unchanged', async () => {
    const py = await makeCapsule({ language: 'python', runtime: 'pyodide' });
    expect(capsuleStrictVerificationRefusal(py)).toBe('engine-divergent-baseline');
  });
});

describe('compareCapsuleWasmOutput', () => {
  it('passes real capsules with console.log/print lineResults and comparable richOutputs', async () => {
    const capsule = await makeCapsule({
      language: 'javascript',
      runtime: 'web-worker',
      stdout: 'hello\n',
      lineResults: [{ line: 1, value: 'hello', type: 'log' }],
      richOutputs: [{ kind: 'primitive', type: 'string', repr: '"hello"' }],
    });

    const comparison = compareCapsuleWasmOutput(
      capsule,
      {
        status: 'success',
        stdout: 'hello\n',
        stderr: '',
        lineResults: [{ type: 'log', value: 'hello', line: 1 }],
        richOutputs: [{ repr: '"hello"', type: 'string', kind: 'primitive' }],
      },
      { ignoreLineNumbers: false }
    );
    expect(comparison.verdict).toBe('pass');
    expect(comparison.matches).toBe(true);
  });

  it('matches omitted stdout/stderr against empty actual streams', async () => {
    const capsule = await makeCapsule({ runtime: 'web-worker' });
    const comparison = compareCapsuleWasmOutput(
      capsule,
      { status: 'success', stdout: '', stderr: '', lineResults: [], richOutputs: [] },
      { ignoreLineNumbers: false }
    );
    expect(comparison.verdict).toBe('pass');
  });

  it('ignores line numbers in lineResults and richOutputs.origin when verifying targetPath but enforces them for captured source', async () => {
    const capsule = await makeCapsule({
      runtime: 'web-worker',
      stdout: '42\n',
      lineResults: [{ line: 1, value: '42', type: 'log' }],
      richOutputs: [{ kind: 'primitive', type: 'number', repr: '42', origin: { line: 1 } }],
    });
    const shiftedActual = {
      status: 'success',
      stdout: '42\n',
      stderr: '',
      lineResults: [{ line: 4, value: '42', type: 'log' }],
      richOutputs: [{ kind: 'primitive', type: 'number', repr: '42', origin: { line: 4 } }],
    };

    expect(
      compareCapsuleWasmOutput(capsule, shiftedActual, { ignoreLineNumbers: false }).verdict
    ).toBe('fail');
    expect(
      compareCapsuleWasmOutput(capsule, shiftedActual, { ignoreLineNumbers: true }).verdict
    ).toBe('pass');
  });

  it('returns inconclusive for non-comparable richOutputs kinds or timeout/stopped runs', async () => {
    const imageCapsule = await makeCapsule({
      runtime: 'web-worker',
      richOutputs: [{ kind: 'image', src: 'data:image/png;base64,AAA', mime: 'image/png' }],
    });
    expect(
      compareCapsuleWasmOutput(
        imageCapsule,
        {
          status: 'success',
          stdout: '',
          stderr: '',
          lineResults: [],
          richOutputs: [{ kind: 'image', src: 'data:image/png;base64,AAA', mime: 'image/png' }],
        },
        { ignoreLineNumbers: false }
      ).verdict
    ).toBe('inconclusive');

    const okCapsule = await makeCapsule({ runtime: 'web-worker', stdout: 'ok\n' });
    expect(
      compareCapsuleWasmOutput(
        okCapsule,
        { status: 'timeout', stdout: '', stderr: '', lineResults: [], richOutputs: [] },
        { ignoreLineNumbers: false }
      ).verdict
    ).toBe('inconclusive');
  });

  it('returns fail on stdout or lineResult drift', async () => {
    const capsule = await makeCapsule({ runtime: 'web-worker', stdout: 'expected\n' });
    const result = compareCapsuleWasmOutput(
      capsule,
      { status: 'success', stdout: 'different\n', stderr: '', lineResults: [], richOutputs: [] },
      { ignoreLineNumbers: false }
    );
    expect(result.verdict).toBe('fail');
    expect(result.stdout).toBe(false);
  });

  it('fails with output-drift when actual output is truncated at MAX_STREAM_BYTES', async () => {
    const exactLimit = 'a'.repeat(MAX_STREAM_BYTES);
    const capsule = await makeCapsule({ runtime: 'web-worker', stdout: exactLimit });
    const result = compareCapsuleWasmOutput(
      capsule,
      {
        status: 'success',
        stdout: exactLimit,
        stderr: '',
        lineResults: [],
        richOutputs: [],
        truncated: true,
      },
      { ignoreLineNumbers: false }
    );
    expect(result.verdict).toBe('fail');
    expect(result.matches).toBe(false);
    expect(result.reason).toBe('output-drift');
  });
});
