/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityResolution } from '../../src/main/ipc/projectCapabilities';

const mocks = vi.hoisted(() => ({
  resolveCapabilityPath: vi.fn<
    (
      rootId: unknown,
      relativePath: unknown,
      operation: 'read' | 'write' | 'delete'
    ) => Promise<CapabilityResolution>
  >(),
}));

vi.mock('../../src/main/ipc/projectCapabilities', () => ({
  resolveCapabilityPath: mocks.resolveCapabilityPath,
}));

import {
  CapabilityError,
  EMPTY_DIR_IGNORE,
  HIDDEN_ENTRIES,
  coerceBundleBytes,
  coercePositiveLimit,
  dirnameRelative,
  isRecord,
  joinRelative,
  resolveOrThrow,
  shouldHide,
} from '../../src/main/ipc/fs/fsShared';

describe('fsShared helpers', () => {
  beforeEach(() => {
    mocks.resolveCapabilityPath.mockReset();
  });

  it('hides configured entries and dotfiles except .env and .gitignore', () => {
    expect(HIDDEN_ENTRIES.has('node_modules')).toBe(true);
    expect(EMPTY_DIR_IGNORE.has('.DS_Store')).toBe(true);
    expect(shouldHide('.git')).toBe(true);
    expect(shouldHide('node_modules')).toBe(true);
    expect(shouldHide('.secret')).toBe(true);
    expect(shouldHide('.env')).toBe(false);
    expect(shouldHide('.gitignore')).toBe(false);
    expect(shouldHide('index.ts')).toBe(false);
  });

  it('joins and extracts relative paths consistently across POSIX and Windows separators', () => {
    expect(joinRelative('', 'src', 'utils/', '/file.ts')).toBe('src/utils/file.ts');
    expect(joinRelative('/leading/', '//nested//', 'leaf/')).toBe('leading/nested/leaf');
    expect(joinRelative('', '')).toBe('');

    expect(dirnameRelative('src/utils/file.ts')).toBe('src/utils');
    expect(dirnameRelative('src\\utils\\file.ts')).toBe('src/utils');
    expect(dirnameRelative('src/mixed\\leaf.ts')).toBe('src/mixed');
    expect(dirnameRelative('file.ts')).toBe('');
    expect(dirnameRelative('')).toBe('');
  });

  it('checks plain object records and coerces binary bundle views', () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord('str')).toBe(false);

    const raw = new Uint8Array([10, 20, 30, 40]);
    expect(coerceBundleBytes(raw)).toBe(raw);
    expect(Array.from(coerceBundleBytes(raw.buffer) ?? [])).toEqual([10, 20, 30, 40]);

    const subView = new DataView(raw.buffer, 1, 2);
    expect(Array.from(coerceBundleBytes(subView) ?? [])).toEqual([20, 30]);
    expect(coerceBundleBytes('not-bytes')).toBeNull();
    expect(coerceBundleBytes(null)).toBeNull();
  });

  it('clamps positive limits and falls back on non-finite or non-numeric inputs', () => {
    expect(coercePositiveLimit(undefined, 25, 100)).toBe(25);
    expect(coercePositiveLimit('10', 25, 100)).toBe(25);
    expect(coercePositiveLimit(Number.NaN, 25, 100)).toBe(25);
    expect(coercePositiveLimit(Number.POSITIVE_INFINITY, 25, 100)).toBe(25);
    expect(coercePositiveLimit(0, 25, 100)).toBe(1);
    expect(coercePositiveLimit(-7, 25, 100)).toBe(1);
    expect(coercePositiveLimit(12.9, 25, 100)).toBe(12);
    expect(coercePositiveLimit(500, 25, 100)).toBe(100);
  });

  it('resolves valid capabilities, forwards arguments, throws CapabilityError, and propagates unexpected errors', async () => {
    mocks.resolveCapabilityPath.mockResolvedValueOnce({
      ok: true,
      absolutePath: '/repo/src/a.ts',
      rootPath: '/repo',
    });
    await expect(resolveOrThrow('root-1', 'src/a.ts', 'read')).resolves.toEqual({
      absolutePath: '/repo/src/a.ts',
      rootPath: '/repo',
    });

    mocks.resolveCapabilityPath.mockResolvedValueOnce({
      ok: false,
      error: 'blocked-path',
    });
    await expect(resolveOrThrow('root-2', '.ssh/id_rsa', 'write')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CapabilityError &&
        err.code === 'blocked-path' &&
        err.message === 'Filesystem capability error: blocked-path'
    );

    mocks.resolveCapabilityPath.mockRejectedValueOnce(new Error('io-failure'));
    await expect(resolveOrThrow('root-3', 'tmp.ts', 'delete')).rejects.toThrow('io-failure');

    expect(mocks.resolveCapabilityPath).toHaveBeenNthCalledWith(1, 'root-1', 'src/a.ts', 'read');
    expect(mocks.resolveCapabilityPath).toHaveBeenNthCalledWith(2, 'root-2', '.ssh/id_rsa', 'write');
    expect(mocks.resolveCapabilityPath).toHaveBeenNthCalledWith(3, 'root-3', 'tmp.ts', 'delete');
  });
});
