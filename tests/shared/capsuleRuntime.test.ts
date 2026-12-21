import { describe, expect, it } from 'vitest';
import { capsuleRuntimeForMode, capsuleRuntimeOf } from '../../src/shared/capsuleRuntime';
import type { RunCapsuleV1 } from '../../src/shared/runCapsule';

function makeCapsule(overrides?: {
  language?: string;
  runtimeMode?: string;
  platform?: 'web' | 'desktop';
  runtime?: string;
}): RunCapsuleV1 {
  return {
    version: 1,
    capsuleId: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-12-21T00:00:00.000Z',
    appVersion: '2.7.0',
    tab: {
      name: 'main.js',
      language: overrides?.language ?? 'javascript',
      runtimeMode: overrides?.runtimeMode ?? 'worker',
      workflowMode: 'run',
    },
    source: { content: '1 + 1', contentHash: 'abc' },
    input: {},
    result: { status: 'success', durationMs: 5 },
    environment: {
      platform: overrides?.platform ?? 'web',
      runner: 'javascript',
      ...(overrides?.runtime !== undefined ? { runtime: overrides.runtime } : {}),
    },
    privacy: { redactionVersion: '1', omittedFields: [] },
  };
}

describe('capsuleRuntime', () => {
  it('maps toolbar runtime modes to capsule runtimes', () => {
    expect(capsuleRuntimeForMode('worker')).toBe('web-worker');
    expect(capsuleRuntimeForMode('node')).toBe('node');
    expect(capsuleRuntimeForMode('deno')).toBe('deno');
    expect(capsuleRuntimeForMode('bun')).toBe('bun');
    expect(capsuleRuntimeForMode('browser-preview')).toBe('browser-preview');
  });

  it('prefers a valid recorded runtime over inferred language or mode', () => {
    const capsule = makeCapsule({
      language: 'python',
      runtimeMode: 'worker',
      platform: 'desktop',
      runtime: 'local-process',
    });
    expect(capsuleRuntimeOf(capsule)).toBe('local-process');
  });

  it('falls back to JS/TS runtimeMode inference when recorded runtime is missing or unknown', () => {
    expect(capsuleRuntimeOf(makeCapsule({ language: 'javascript', runtimeMode: 'worker' }))).toBe(
      'web-worker'
    );
    expect(
      capsuleRuntimeOf(
        makeCapsule({
          language: 'typescript',
          runtimeMode: 'deno',
          platform: 'desktop',
          runtime: 'future-runtime',
        })
      )
    ).toBe('deno');
    expect(
      capsuleRuntimeOf(makeCapsule({ language: 'javascript', runtimeMode: 'unknown-mode' }))
    ).toBeNull();
  });

  it('infers web Pyodide and Ruby WASM for legacy capsules while returning null on desktop or other languages', () => {
    expect(
      capsuleRuntimeOf(makeCapsule({ language: 'python', platform: 'web', runtimeMode: 'worker' }))
    ).toBe('pyodide');
    expect(
      capsuleRuntimeOf(makeCapsule({ language: 'ruby', platform: 'web', runtimeMode: 'worker' }))
    ).toBe('ruby-wasm');
    expect(
      capsuleRuntimeOf(makeCapsule({ language: 'go', platform: 'web', runtimeMode: 'worker' }))
    ).toBeNull();
    expect(
      capsuleRuntimeOf(
        makeCapsule({ language: 'python', platform: 'desktop', runtimeMode: 'node' })
      )
    ).toBeNull();
    expect(
      capsuleRuntimeOf(makeCapsule({ language: 'ruby', platform: 'desktop', runtimeMode: 'node' }))
    ).toBeNull();
  });
});
