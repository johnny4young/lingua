/**
 * Runs the real scope-capture helper under CPython. Skipped where no python3
 * is installed.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

// The worker module reads `self` while it loads.
vi.stubGlobal('self', globalThis);
const { PYTHON_CAPTURE_HELPER_SRC } = await import('../../src/renderer/workers/python-worker-serialization');

const hasPython = spawnSync('python3', ['--version']).status === 0;

function captureScope(userCode: string): Record<string, { kind: string; message?: string; length?: number }> {
  const program = [
    '__lingua_boot_globals = frozenset(globals().keys()) | {"__lingua_boot_globals", "__lingua_capture_scope"}',
    PYTHON_CAPTURE_HELPER_SRC,
    userCode,
    'print(__lingua_capture_scope(3, 50, 50, 50, set()))',
  ].join('\n');
  const result = spawnSync('python3', ['-I', '-c', program], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  const { variables } = JSON.parse(result.stdout) as { variables: Array<{ name: string; value: { kind: string } }> };
  return Object.fromEntries(variables.map(variable => [variable.name, variable.value]));
}

describe.skipIf(!hasPython)('Python scope capture', () => {
  it('shows an object under every name that refers to it', () => {
    const scope = captureScope('a = [1, 2]\nb = a\nholder = {"first": a, "second": a}');
    expect(scope.a).toMatchObject({ kind: 'array', length: 2 });
    expect(scope.b).toMatchObject({ kind: 'array', length: 2 });
    expect(JSON.stringify(scope.holder)).not.toContain('Circular reference');
  });

  it('still stops at a real cycle', () => {
    const scope = captureScope('loop = []\nloop.append(loop)');
    expect(JSON.stringify(scope.loop)).toContain('Circular reference');
  });
});
