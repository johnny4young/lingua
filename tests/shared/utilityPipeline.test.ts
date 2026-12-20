/**
 * utilityPipeline schema + engine tests.
 *
 * Exercises: parsers (happy + every shape rejection),
 * `tryImportPipelineJson` closed reject reasons, the `runPipeline`
 * engine (single step OK, skip-on-upstream-failure, incompatible
 * kind via synthetic adapter, timeout, byte-cap exceeded), aggregate
 * status mapping, and helper exports.
 */

import { describe, expect, it } from 'vitest';
import {
  PIPELINE_RUN_STATUSES,
  PIPELINE_STEP_STATUSES,
  STEP_VALUE_BYTE_CAP,
  bucketStepCount,
  createBlankPipeline,
  createBlankStep,
  parsePipeline,
  parsePipelineStep,
  runPipeline,
  tryImportPipelineJson,
  type PipelineStepV1,
  type UtilityPipelineV1,
} from '../../src/shared/utilityPipeline';

function fixturePipeline(): UtilityPipelineV1 {
  return {
    version: 1,
    id: 'pipe-1',
    name: 'sample',
    steps: [
      {
        id: 'step-1',
        utilityId: 'base64-decode',
        options: {},
      },
      {
        id: 'step-2',
        utilityId: 'json-format',
        options: { indent: '2' },
      },
    ],
    createdAt: '2026-05-26T00:00:00.000Z',
    updatedAt: '2026-05-26T00:00:00.000Z',
  };
}

describe('PIPELINE_STEP_STATUSES', () => {
  it('is a closed seven-status enum', () => {
    expect([...PIPELINE_STEP_STATUSES].sort()).toEqual([
      'disabled',
      'error',
      'incompatible',
      'ok',
      'paused',
      'skipped',
      'timeout',
    ]);
  });
});

describe('PIPELINE_RUN_STATUSES', () => {
  it('is a closed four-status aggregate enum', () => {
    expect([...PIPELINE_RUN_STATUSES].sort()).toEqual([
      'all-failed',
      'all-ok',
      'incompatible',
      'partial',
    ]);
  });
});

describe('bucketStepCount', () => {
  it('matches DEPENDENCY_COUNT_BUCKETS', () => {
    expect(bucketStepCount(0)).toBe('0');
    expect(bucketStepCount(1)).toBe('1');
    expect(bucketStepCount(3)).toBe('2-5');
    expect(bucketStepCount(7)).toBe('6-10');
    expect(bucketStepCount(50)).toBe('>10');
  });
});

describe('parsePipelineStep', () => {
  it('round-trips a valid step', () => {
    const parsed = parsePipelineStep({
      id: 'step-1',
      utilityId: 'base64-decode',
      options: {},
    });
    expect(parsed?.id).toBe('step-1');
    expect(parsed?.utilityId).toBe('base64-decode');
  });

  it('rejects unknown utility id', () => {
    expect(
      parsePipelineStep({ id: 'step-1', utilityId: 'unknown-xyz', options: {} })
    ).toBeNull();
  });

  it('rejects missing options object', () => {
    expect(
      parsePipelineStep({ id: 'step-1', utilityId: 'base64-decode' })
    ).toBeNull();
  });
});

describe('parsePipeline', () => {
  it('round-trips a valid pipeline', () => {
    const parsed = parsePipeline(fixturePipeline());
    expect(parsed).not.toBeNull();
    expect(parsed?.steps).toHaveLength(2);
  });

  it('rejects wrong version', () => {
    expect(parsePipeline({ ...fixturePipeline(), version: 2 })).toBeNull();
  });

  it('drops steps with unknown utility ids (forward-version compat)', () => {
    const parsed = parsePipeline({
      ...fixturePipeline(),
      steps: [
        { id: 'step-1', utilityId: 'base64-decode', options: {} },
        { id: 'step-2', utilityId: 'unknown-future', options: {} },
        { id: 'step-3', utilityId: 'json-format', options: { indent: '2' } },
      ],
    });
    expect(parsed?.steps).toHaveLength(2);
    expect(parsed?.steps[0]?.utilityId).toBe('base64-decode');
    expect(parsed?.steps[1]?.utilityId).toBe('json-format');
  });

  it('rejects duplicate step ids', () => {
    expect(
      parsePipeline({
        ...fixturePipeline(),
        steps: [
          { id: 'step-1', utilityId: 'base64-decode', options: {} },
          { id: 'step-1', utilityId: 'json-format', options: { indent: '2' } },
        ],
      })
    ).toBeNull();
  });

  it('rejects more than PIPELINE_MAX_STEPS', () => {
    const overSized = {
      ...fixturePipeline(),
      steps: Array.from({ length: 51 }, (_, i) => ({
        id: `step-${i}`,
        utilityId: 'base64-decode' as const,
        options: {},
      })),
    };
    expect(parsePipeline(overSized)).toBeNull();
  });
});

describe('tryImportPipelineJson', () => {
  it('decodes a valid pipeline', () => {
    const json = JSON.stringify(fixturePipeline());
    const outcome = tryImportPipelineJson(json, 0);
    expect(outcome.ok).toBe(true);
  });

  it('rejects empty input as malformed-json', () => {
    const outcome = tryImportPipelineJson('   ', 0);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed-json');
  });

  it('rejects unknown utility id with the truncated set', () => {
    const broken = {
      ...fixturePipeline(),
      steps: [
        { id: 'step-1', utilityId: 'made-up', options: {} },
      ],
    };
    const outcome = tryImportPipelineJson(JSON.stringify(broken), 0);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('unknown-utility-id');
    expect(outcome.detail).toContain('made-up');
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'base64-decode'],
    ['a missing id', { utilityId: 'base64-decode', options: {} }],
    ['an empty id', { id: '', utilityId: 'base64-decode', options: {} }],
    ['a numeric id', { id: 42, utilityId: 'base64-decode', options: {} }],
    ['a missing utility id', { id: 'broken', options: {} }],
    ['a numeric utility id', { id: 'broken', utilityId: 42, options: {} }],
    ['missing options', { id: 'broken', utilityId: 'regex-replace' }],
    ['null options', { id: 'broken', utilityId: 'regex-replace', options: null }],
    ['array options', { id: 'broken', utilityId: 'regex-replace', options: [] }],
  ])('rejects %s instead of silently dropping an imported step', (_label, invalidStep) => {
    const valid = fixturePipeline();
    const broken = { ...valid, steps: [valid.steps[0], invalidStep, valid.steps[1]] };
    expect(tryImportPipelineJson(JSON.stringify(broken), 0)).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
      detail: 'step 2 is malformed',
    });
    // Recovery of an already-saved library remains deliberately lenient.
    expect(parsePipeline(broken)?.steps).toEqual(valid.steps);
  });

  it('rejects a recipe whose only step is malformed instead of importing an empty recipe', () => {
    const broken = { ...fixturePipeline(), steps: [{ id: 'step-1', utilityId: 'base64-decode' }] };
    expect(tryImportPipelineJson(JSON.stringify(broken), 0)).toMatchObject({
      ok: false,
      reason: 'invalid-shape',
    });
  });

  it('preserves an intentionally empty recipe and valid step options unchanged', () => {
    const empty = { ...fixturePipeline(), steps: [] };
    expect(tryImportPipelineJson(JSON.stringify(empty), 0)).toEqual({
      ok: true,
      pipeline: empty,
      warnings: [],
    });
    const valid = fixturePipeline();
    expect(tryImportPipelineJson(JSON.stringify(valid), 0)).toEqual({
      ok: true,
      pipeline: valid,
      warnings: [],
    });
  });

  it('rejects duplicate step ids as invalid-shape', () => {
    const broken = {
      ...fixturePipeline(),
      steps: [
        { id: 'step-1', utilityId: 'base64-decode', options: {} },
        { id: 'step-1', utilityId: 'json-format', options: { indent: '2' } },
      ],
    };
    const outcome = tryImportPipelineJson(JSON.stringify(broken), 0);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('invalid-shape');
  });

  it('rejects wrong-version', () => {
    const outcome = tryImportPipelineJson(
      JSON.stringify({ ...fixturePipeline(), version: 99 }),
      0
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('wrong-version');
  });

  it('rejects when current pipeline count is at cap', () => {
    const outcome = tryImportPipelineJson(JSON.stringify(fixturePipeline()), 100);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('cap-exceeded');
  });
});

describe('runPipeline', () => {
  it('runs a single-step pipeline successfully', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-decode' }));
    const outcome = await runPipeline(pipeline, 'aGVsbG8=', { skipYield: true });
    expect(outcome.status).toBe('all-ok');
    expect(outcome.results[0]?.status).toBe('ok');
    expect(outcome.results[0]?.output).toBe('hello');
  });

  it('cascades skip after upstream failure', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-decode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'json-format' }));
    const outcome = await runPipeline(pipeline, 'not-valid-base64-😀', { skipYield: true });
    expect(outcome.status).toBe('all-failed');
    expect(outcome.results[0]?.status).toBe('error');
    expect(outcome.results[1]?.status).toBe('skipped');
  });

  it('feeds a json output to a text step', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'base64-encode' }));
    const outcome = await runPipeline(pipeline, '{"a":1}', { skipYield: true });
    expect(outcome.status).toBe('all-ok');
    expect(outcome.results.map((result) => result.status)).toEqual(['ok', 'ok']);
  });

  it('chains Base64 decode → JSON format', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-decode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'json-format' }));
    // Base64 of `{"a":1}` is `eyJhIjoxfQ==`
    const outcome = await runPipeline(pipeline, 'eyJhIjoxfQ==', { skipYield: true });
    expect(outcome.status).toBe('all-ok');
    expect(outcome.results[0]?.output).toBe('{"a":1}');
    expect(outcome.results[1]?.output).toBe('{\n  "a": 1\n}');
  });

  it('streams partial results via onStepSettled', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-decode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'json-format' }));
    const streamed: string[] = [];
    await runPipeline(pipeline, 'eyJhIjoxfQ==', {
      skipYield: true,
      onStepSettled: (result) => {
        streamed.push(`${result.stepId}:${result.status}`);
      },
    });
    expect(streamed).toEqual(['s1:ok', 's2:ok']);
  });

  it('aggregates as partial when some steps succeed and some fail', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-encode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'json-format' }));
    const outcome = await runPipeline(pipeline, 'plain text', { skipYield: true });
    // s1: base64-encode (ok). s2: json-format on the base64 string (invalid JSON, error). Aggregate: partial.
    expect(outcome.results[0]?.status).toBe('ok');
    expect(outcome.results[1]?.status).toBe('error');
    expect(outcome.status).toBe('partial');
  });

  it('fails the first step before running its adapter when initial input exceeds the byte cap', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'url-encode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'url-decode' }));
    const outcome = await runPipeline(
      pipeline,
      'a'.repeat(STEP_VALUE_BYTE_CAP + 1),
      { skipYield: true }
    );
    expect(outcome.status).toBe('all-failed');
    expect(outcome.results[0]?.status).toBe('error');
    expect(outcome.results[0]?.output).toBeUndefined();
    expect(outcome.results[0]?.errorMessage).toContain('Input exceeded');
    expect(outcome.results[1]?.status).toBe('skipped');
  });

  it('resumes past a settled prefix without re-running prior generator steps', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'uuid' }));
    pipeline.steps.push({
      ...createBlankStep({ id: 's2', utilityId: 'url-encode' }),
      breakpoint: true,
    });
    pipeline.steps.push(createBlankStep({ id: 's3', utilityId: 'base64-encode' }));

    const first = await runPipeline(pipeline, '', { skipYield: true });
    const generatedUuid = first.results[0]?.output;
    expect(typeof generatedUuid).toBe('string');
    expect(first.results.map((r) => r.status)).toEqual(['ok', 'ok', 'paused']);

    const streamedTail: string[] = [];
    const resumed = await runPipeline(pipeline, '', {
      skipYield: true,
      resume: {
        prefixResults: first.results.slice(0, 2),
        chainedInput: first.results[1]!.output!,
      },
      onStepSettled: (r) => streamedTail.push(r.stepId),
    });
    expect(streamedTail).toEqual(['s3']);
    expect(resumed.status).toBe('all-ok');
    expect(resumed.results[0]?.output).toBe(generatedUuid);
    expect(resumed.results[1]?.input).toBeUndefined();
    expect(resumed.results[2]?.output).toBe(btoa(encodeURIComponent(generatedUuid!)));
  });

  it('fails a step when the produced output exceeds the byte cap', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-encode' }));
    const outcome = await runPipeline(
      pipeline,
      'a'.repeat(STEP_VALUE_BYTE_CAP),
      { skipYield: true }
    );
    expect(outcome.status).toBe('all-failed');
    expect(outcome.results[0]?.status).toBe('error');
    expect(outcome.results[0]?.output).toBeUndefined();
    expect(outcome.results[0]?.errorMessage).toContain('Step output exceeded');
  });

  it('returns all-ok for an empty-step pipeline', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    const outcome = await runPipeline(pipeline, '', { skipYield: true });
    expect(outcome.status).toBe('all-ok');
    expect(outcome.results).toHaveLength(0);
  });
});

describe('createBlankPipeline + createBlankStep', () => {
  it('produces a versioned shell with empty steps', () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    expect(pipeline.version).toBe(1);
    expect(pipeline.steps).toEqual([]);
  });

  it('seeds a step with the adapter default options', () => {
    const step = createBlankStep({ id: 's1', utilityId: 'json-format' });
    expect(step.utilityId).toBe('json-format');
    expect(step.options).toEqual({ indent: '2' });
  });
});

describe('step controls', () => {
  const step = (id: string, utilityId: PipelineStepV1['utilityId'], controls: Partial<PipelineStepV1> = {}): PipelineStepV1 => ({
    ...createBlankStep({ id, utilityId }),
    ...controls,
  });
  const pipeline = (steps: PipelineStepV1[]) => ({ ...createBlankPipeline({ id: 'p' }), steps });
  const summary = async (steps: PipelineStepV1[], input: string) => {
    const outcome = await runPipeline(pipeline(steps), input, { skipYield: true });
    return { status: outcome.status, results: outcome.results.map((r) => [r.stepId, r.status, r.output, r.input]) };
  };

  it('passes the input through a disabled step', async () => {
    expect(await summary([step('a', 'url-encode', { disabled: true }), step('b', 'base64-encode')], 'a b')).toEqual({
      status: 'all-ok',
      results: [
        ['a', 'disabled', undefined, undefined],
        ['b', 'ok', btoa('a b'), undefined],
      ],
    });
  });

  it('counts a run with every step disabled as passing, with nothing to show', async () => {
    expect(await summary([step('a', 'url-encode', { disabled: true })], 'x')).toEqual({
      status: 'all-ok',
      results: [['a', 'disabled', undefined, undefined]],
    });
  });

  it('stops after a breakpoint and shows what that step received and returned', async () => {
    const steps = [step('a', 'url-encode'), step('b', 'base64-encode', { breakpoint: true }), step('c', 'url-decode')];
    expect(await summary(steps, 'a b')).toEqual({
      status: 'all-ok',
      results: [
        ['a', 'ok', 'a%20b', undefined],
        ['b', 'ok', btoa('a%20b'), 'a%20b'],
        ['c', 'paused', undefined, undefined],
      ],
    });
  });

  it('keeps a disabled step disabled behind a breakpoint, so nothing is held back for it', async () => {
    const steps = [step('a', 'url-encode', { breakpoint: true }), step('b', 'url-decode'), step('c', 'base64-encode', { disabled: true })];
    expect((await summary(steps, 'a b')).results.map(([, state]) => state)).toEqual(['ok', 'paused', 'disabled']);
    const tail = [step('a', 'url-encode', { breakpoint: true }), step('b', 'base64-encode', { disabled: true })];
    expect((await summary(tail, 'a b')).results.map(([, state]) => state)).toEqual(['ok', 'disabled']);
  });

  it('lets a failure win over a breakpoint', async () => {
    const steps = [step('a', 'url-decode', { breakpoint: true }), step('b', 'url-encode')];
    const { results, status } = await summary(steps, '%');
    expect(status).toBe('all-failed');
    expect(results.map(([id, state]) => [id, state])).toEqual([
      ['a', 'error'],
      ['b', 'skipped'],
    ]);
  });

  it('ignores a breakpoint on a disabled step', async () => {
    const steps = [step('a', 'url-encode', { disabled: true, breakpoint: true }), step('b', 'url-encode')];
    expect((await summary(steps, 'a b')).results.map(([, state]) => state)).toEqual(['disabled', 'ok']);
  });

  it('shows the passed-through value at a breakpoint after a disabled step', async () => {
    const steps = [step('a', 'url-encode', { disabled: true }), step('b', 'url-encode', { breakpoint: true })];
    expect((await summary(steps, 'a b')).results[1]).toEqual(['b', 'ok', 'a%20b', 'a b']);
  });

  it('reports Input exceeded rather than Upstream output exceeded when leading steps are disabled', async () => {
    const pipeline = createBlankPipeline({ id: 'p-disabled-cap' });
    pipeline.steps = [
      step('a', 'url-encode', { disabled: true }),
      step('b', 'url-encode'),
    ];
    const outcome = await runPipeline(pipeline, 'x'.repeat(STEP_VALUE_BYTE_CAP + 8), {
      skipYield: true,
    });
    expect(outcome.results[0]?.status).toBe('disabled');
    expect(outcome.results[1]?.status).toBe('error');
    expect(outcome.results[1]?.errorMessage).toBe(`Input exceeded ${STEP_VALUE_BYTE_CAP} bytes`);
  });

  it('preserves prior step durations on resumed runs and ignores out-of-bounds resume prefixes', async () => {
    const pipeline = createBlankPipeline({ id: 'p-resume-duration' });
    pipeline.steps = [step('a', 'url-encode'), step('b', 'base64-encode')];
    const resumed = await runPipeline(pipeline, 'a b', {
      skipYield: true,
      resume: {
        prefixResults: [
          { stepId: 'a', utilityId: 'url-encode', status: 'ok', output: 'a%20b', durationMs: 42 },
        ],
        chainedInput: 'a%20b',
      },
    });
    expect(resumed.durationMs).toBeGreaterThanOrEqual(42);
    expect(resumed.results[1]?.output).toBe(btoa('a%20b'));

    const overlong = await runPipeline(pipeline, 'hi', {
      skipYield: true,
      resume: {
        prefixResults: [
          { stepId: 'a', utilityId: 'url-encode', status: 'ok', output: 'x', durationMs: 1 },
          { stepId: 'b', utilityId: 'base64-encode', status: 'ok', output: 'y', durationMs: 1 },
          { stepId: 'c', utilityId: 'url-decode', status: 'ok', output: 'z', durationMs: 1 },
        ],
        chainedInput: 'z',
      },
    });
    expect(overlong.results).toHaveLength(2);
    expect(overlong.results[1]?.output).toBe(btoa('hi'));
  });

  it('keeps the controls through a parse, only when they are exactly true', () => {
    const raw = { id: 's', utilityId: 'url-encode', options: {} };
    expect(parsePipelineStep({ ...raw, disabled: true, breakpoint: true })).toEqual({ ...raw, disabled: true, breakpoint: true });
    expect(parsePipelineStep({ ...raw, disabled: 'yes', breakpoint: 1 })).toEqual(raw);
    const shell = { version: 1, id: 'p', name: '', createdAt: 'a', updatedAt: 'b', steps: [] };
    expect(parsePipeline({ ...shell, autoBake: true })?.autoBake).toBe(true);
    expect(parsePipeline({ ...shell, autoBake: 'yes' })).not.toHaveProperty('autoBake');
  });

  it('keeps the source tool id through a parse and an import, and drops anything else there', () => {
    const shell = { version: 1, id: 'p', name: '', createdAt: 'a', updatedAt: 'b', steps: [] };
    expect(parsePipeline({ ...shell, sourceToolId: 'jwt' })?.sourceToolId).toBe('jwt');
    for (const bad of ['', 'JWT', '../jwt', 'a'.repeat(41), 7]) {
      expect(parsePipeline({ ...shell, sourceToolId: bad })).not.toHaveProperty('sourceToolId');
    }
    const imported = tryImportPipelineJson(JSON.stringify({ ...shell, sourceToolId: 'url-parser' }), 0);
    expect(imported.ok && imported.pipeline.sourceToolId).toBe('url-parser');
  });

});
