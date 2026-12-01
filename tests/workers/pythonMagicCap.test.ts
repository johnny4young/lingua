/**
 * Runs the real execution bootstrap under CPython to pin how the per-run
 * magic-comment cap coalesces a line. Skipped where no python3 is installed.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildPythonExecutionBootstrapSource } from '../../src/renderer/workers/python-worker-sources';
import { MAX_MAGIC_COMMENT_ENTRIES } from '../../src/shared/runnerLimits';

const hasPython = spawnSync('python3', ['--version']).status === 0;

function magicRecords(userCode: string): Array<{ line: number; value: string; passes?: number }> {
  const bootstrap = buildPythonExecutionBootstrapSource({ richConsoleEnabled: false, sourceMappingEnabled: false });
  const dump = '\nimport json\nsys.__stdout__.write(json.dumps(__lingua_magic_results))\n';
  const result = spawnSync('python3', ['-c', `${bootstrap}\n${userCode}${dump}`], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

describe.skipIf(!hasPython)('Python magic-comment cap', () => {
  it('keeps the cap and gives the coalesced entry its line total', () => {
    const records = magicRecords('for i in range(5000):\n    __mc(2, lambda: i * 2)\n__mc(3, lambda: "after")\n');
    expect(records).toHaveLength(MAX_MAGIC_COMMENT_ENTRIES + 1);
    const lineTwo = records.filter(record => record.line === 2);
    expect(lineTwo.at(-1)).toMatchObject({ value: '9998', passes: 5000 });
    expect(lineTwo[0]).not.toHaveProperty('passes');
    // A line first reached past the cap still gets its own entry.
    expect(records.at(-1)).toMatchObject({ line: 3, value: "'after'" });
  });
});
