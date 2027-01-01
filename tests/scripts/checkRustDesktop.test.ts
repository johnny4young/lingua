import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildRustDesktopCheckSteps, main } from '../../scripts/check-rust-desktop.mjs';

const repoRoot = path.resolve(__dirname, '../..');

describe('check-rust-desktop', () => {
  it('plans wry-bridge sync, fmt, clippy -D warnings, and test for rust/desktop', () => {
    const steps = buildRustDesktopCheckSteps(repoRoot);
    expect(steps).toHaveLength(4);
    expect(steps[0]?.args).toEqual([
      path.join('scripts', 'build-rust-desktop-bridge.mjs'),
      '--check',
    ]);
    expect(steps[2]?.args).toEqual([
      'clippy',
      '--locked',
      '--manifest-path',
      path.join('rust', 'desktop', 'Cargo.toml'),
      '--all-targets',
      '--profile',
      'test',
      '--',
      '-D',
      'warnings',
    ]);
    expect(steps.at(-1)?.args).toEqual([
      'test',
      '--locked',
      '--manifest-path',
      path.join('rust', 'desktop', 'Cargo.toml'),
    ]);
  });

  it('fails closed when run in a directory with no Rust desktop manifest', () => {
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-desktop-empty-'));
    let err = '';
    try {
      const code = main({
        cwd: emptyRoot,
        stderr: {
          write: (s: string) => {
            err += s;
            return true;
          },
        } as NodeJS.WriteStream,
      });
      expect(code).toBe(1);
      expect(err).toContain('Missing expected Rust desktop manifest');
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
