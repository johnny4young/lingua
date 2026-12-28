import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  LIFTED_LIBRARY_CRATES,
  buildRustCheckSteps,
  main,
} from '../../scripts/check-rust-cli.mjs';

const repoRoot = path.resolve(__dirname, '../..');

describe('check-rust-cli', () => {
  it('plans fmt, clippy -D warnings, and test for every lifted library crate and rust/app', () => {
    const steps = buildRustCheckSteps(repoRoot);
    expect(steps).toHaveLength((LIFTED_LIBRARY_CRATES.length + 1) * 3);
    expect(steps.at(-1)?.args).toEqual(['test', '--manifest-path', path.join('rust', 'app', 'Cargo.toml')]);

    const skipTrycmdSteps = buildRustCheckSteps(repoRoot, { skipTrycmd: true });
    expect(skipTrycmdSteps.at(-1)?.args).toEqual([
      'test',
      '--manifest-path',
      path.join('rust', 'app', 'Cargo.toml'),
      '--bins',
    ]);
  });

  it('fails closed when run in a directory with no Rust crates', () => {
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-cli-empty-'));
    let err = '';
    try {
      const code = main([], {
        cwd: emptyRoot,
        stderr: { write: (s: string) => { err += s; return true; } } as NodeJS.WriteStream,
      });
      expect(code).toBe(1);
      expect(err).toContain('Missing expected lifted crate manifest');
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
