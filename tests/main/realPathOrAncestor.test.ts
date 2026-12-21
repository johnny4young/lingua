/** @vitest-environment node */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realParentPath, realPathOrAncestor } from '../../src/main/realPathOrAncestor';

describe('realPathOrAncestor', () => {
  let base = '';

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'lingua-real-ancestor-')));
  });

  afterEach(async () => {
    await chmod(path.join(base, 'locked'), 0o755).catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });

  it('re-attaches a missing tail to the nearest existing ancestor', async () => {
    await expect(realPathOrAncestor(path.join(base, 'a', 'b.ts'))).resolves.toBe(
      path.join(base, 'a', 'b.ts')
    );
  });

  it('fails closed on a dangling link and keeps a leaf link name in realParentPath', async () => {
    const link = path.join(base, 'dangling');
    await symlink(path.join(base, 'gone'), link);
    await expect(realPathOrAncestor(link)).resolves.toBeNull();
    await expect(realPathOrAncestor(path.join(link, 'child.ts'))).resolves.toBeNull();
    await expect(realParentPath(link)).resolves.toBe(link);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails closed when a directory cannot be searched instead of trusting the lexical name',
    async () => {
      const locked = path.join(base, 'locked');
      await mkdir(locked);
      await symlink('/etc', path.join(locked, 'link'));
      await chmod(locked, 0o000);
      await expect(realPathOrAncestor(path.join(locked, 'link', 'passwd'))).resolves.toBeNull();
      await expect(realParentPath(path.join(locked, 'link', 'passwd'))).resolves.toBeNull();
    }
  );
});
