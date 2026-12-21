/** @vitest-environment node */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      throw new Error('no userData in unit test');
    },
  },
}));

import {
  _resetFilesystemApprovalsForTests,
  pathInsideApprovedScope,
  pathIntersectsApprovedScope,
  rememberApprovedFile,
  rememberApprovedRoot,
} from '../../src/main/ipc/fs/fsApprovals';

describe('fsApprovals symlink & canonical path handling', () => {
  let baseDir = '';
  let realRepo = '';
  let linkRepo = '';
  let siblingDir = '';

  beforeEach(async () => {
    _resetFilesystemApprovalsForTests();
    baseDir = await mkdtemp(path.join(tmpdir(), 'lingua-fs-approvals-'));
    realRepo = path.join(baseDir, 'real-repo');
    linkRepo = path.join(baseDir, 'link-repo');
    siblingDir = path.join(baseDir, 'sibling');
    await mkdir(realRepo, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await symlink(realRepo, linkRepo, 'dir');
    await writeFile(path.join(realRepo, 'a.ts'), 'export const a = 1;\n');
    await writeFile(path.join(siblingDir, 'secret.ts'), 'export const secret = 1;\n');
  });

  afterEach(async () => {
    _resetFilesystemApprovalsForTests();
    if (baseDir) {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it('matches canonical realpath aliases in both directions for existing and deleted files', async () => {
    await rememberApprovedRoot(linkRepo);
    const canonicalRepo = await realpath(realRepo);

    await expect(pathIntersectsApprovedScope(canonicalRepo)).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(canonicalRepo, 'a.ts'))).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(canonicalRepo, 'deleted.ts'))).resolves.toBe(true);

    // Reverse direction: approved via canonical root, queried via symlink alias.
    _resetFilesystemApprovalsForTests();
    await rememberApprovedRoot(canonicalRepo);
    await expect(pathIntersectsApprovedScope(linkRepo)).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(linkRepo, 'a.ts'))).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(linkRepo, 'deleted.ts'))).resolves.toBe(true);
  });

  it('keeps leaf symlinks by name but rejects escaping or dangling symlinked directories', async () => {
    await rememberApprovedRoot(linkRepo);
    const canonicalRepo = await realpath(realRepo);
    await symlink(path.join(siblingDir, 'secret.ts'), path.join(realRepo, 'escape.ts'), 'file');
    await symlink(path.join(siblingDir, 'gone.ts'), path.join(realRepo, 'dangling.ts'), 'file');
    await symlink(siblingDir, path.join(realRepo, 'escape-dir'), 'dir');
    await symlink(path.join(baseDir, 'gone-dir'), path.join(realRepo, 'dangling-dir'), 'dir');

    // Git status and diff treat a leaf symlink as the link itself.
    await expect(pathInsideApprovedScope(path.join(linkRepo, 'escape.ts'))).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(canonicalRepo, 'dangling.ts'))).resolves.toBe(true);

    await expect(pathInsideApprovedScope(path.join(linkRepo, 'escape-dir', 'secret.ts'))).resolves.toBe(false);
    await expect(pathInsideApprovedScope(path.join(canonicalRepo, 'dangling-dir', 'a.ts'))).resolves.toBe(false);
    await expect(pathInsideApprovedScope(path.join(siblingDir, 'secret.ts'))).resolves.toBe(false);
  });

  it('matches approved single files across symlink aliases even after deletion', async () => {
    const aliasFile = path.join(linkRepo, 'a.ts');
    const canonicalFile = await realpath(path.join(realRepo, 'a.ts'));
    await rememberApprovedFile(aliasFile);

    await expect(pathInsideApprovedScope(canonicalFile)).resolves.toBe(true);
    await expect(pathIntersectsApprovedScope(canonicalFile)).resolves.toBe(true);
    await expect(pathInsideApprovedScope(path.join(siblingDir, 'secret.ts'))).resolves.toBe(false);

    await rm(path.join(realRepo, 'a.ts'));
    await expect(pathInsideApprovedScope(canonicalFile)).resolves.toBe(true);
  });

  it('allows symlinks crossing between two approved roots and fails closed on dangling approved roots', async () => {
    const sharedDir = path.join(baseDir, 'shared');
    await mkdir(sharedDir, { recursive: true });
    await writeFile(path.join(sharedDir, 'util.ts'), 'export const u = 1;\n');
    await symlink(sharedDir, path.join(realRepo, 'lib'), 'dir');

    await rememberApprovedRoot(realRepo);
    await rememberApprovedRoot(sharedDir);
    await expect(pathInsideApprovedScope(path.join(realRepo, 'lib', 'util.ts'))).resolves.toBe(true);

    // Dangling approved root must fail closed instead of falling back to lexical approval.
    _resetFilesystemApprovalsForTests();
    const danglingRoot = path.join(baseDir, 'dangling-root');
    await symlink(path.join(baseDir, 'nonexistent-target'), danglingRoot, 'dir');
    await rememberApprovedRoot(danglingRoot);
    await expect(pathInsideApprovedScope(path.join(danglingRoot, 'a.ts'))).resolves.toBe(false);
    await expect(pathIntersectsApprovedScope(path.join(danglingRoot, 'a.ts'))).resolves.toBe(false);
  });
});
