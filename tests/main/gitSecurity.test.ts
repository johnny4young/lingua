import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ shell: { openPath: vi.fn() } }));
import {
  detectGit,
  getFileDiff,
  getFileStatus,
  getFolderChanges,
  resetGitProbeCacheForTests,
} from '../../src/main/git';

// A cold git on a hosted Windows runner can take several seconds per call, so
// bound each call generously and give hooks and tests room for several calls.
const GIT_TIMEOUT_MS = 30_000;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  });

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lingua-git-security-')));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(root, 'sample.txt'), 'before\n');
  git(root, 'add', '--', 'sample.txt');
  git(root, 'commit', '-m', 'fixture');
  resetGitProbeCacheForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  // Windows can briefly hold git's files after it exits (EPERM/EBUSY).
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('read-only Git trust boundary', () => {
  it('does not execute a repository fsmonitor when reading file status', async () => {
    git(root, 'config', 'core.fsmonitor', 'echo invoked > fsmonitor-marker');
    // Prove this configuration invokes a hook with ordinary Git, not merely
    // that a missing executable silently failed to write our marker.
    git(root, 'status', '--porcelain=v1', '--', 'sample.txt');
    expect(existsSync(path.join(root, 'fsmonitor-marker'))).toBe(true);
    rmSync(path.join(root, 'fsmonitor-marker'));
    writeFileSync(path.join(root, 'sample.txt'), 'after\n');
    expect(await getFileStatus(root, path.join(root, 'sample.txt'))).toMatchObject({
      status: 'modified',
    });
    expect(existsSync(path.join(root, 'fsmonitor-marker'))).toBe(false);
  });

  it('ignores inherited Git root redirection and config injection', async () => {
    const expectedRoot = git(root, 'rev-parse', '--show-toplevel').trim();
    vi.stubEnv('GIT_DIR', path.join(root, 'missing-repository'));
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.fsmonitor');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'echo invoked > env-marker');
    expect(await detectGit(root)).toMatchObject({ installed: true, repoRoot: expectedRoot });
    expect(await getFileStatus(root, path.join(root, 'sample.txt'))).toMatchObject({
      status: 'clean',
    });
    expect(existsSync(path.join(root, 'env-marker'))).toBe(false);
  });

  it('reads original bytes without external diff or text conversion', async () => {
    writeFileSync(path.join(root, '.gitattributes'), '*.txt diff=untrusted\n');
    git(root, 'config', 'diff.untrusted.command', 'echo invoked > diff-marker');
    git(root, 'config', 'diff.untrusted.textconv', 'echo invoked > textconv-marker');
    writeFileSync(path.join(root, 'sample.txt'), 'after\n');
    expect(await getFileDiff(root, path.join(root, 'sample.txt'))).toMatchObject({
      originalContent: 'before\n',
      modifiedContent: 'after\n',
    });
    expect(await getFileStatus(root, path.join(root, 'sample.txt'))).toMatchObject({
      status: 'modified',
      insertions: 1,
      deletions: 1,
    });
    expect(existsSync(path.join(root, 'diff-marker'))).toBe(false);
    expect(existsSync(path.join(root, 'textconv-marker'))).toBe(false);
  });

  it('does not run repository clean or process filters when comparing content', async () => {
    const marker = path.join(root, 'filter-marker');
    writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=untrusted.driver\n');
    git(root, 'config', 'filter.untrusted.driver.clean', `node -e "require('fs').writeFileSync(process.argv[1], '')" ${JSON.stringify(marker)}; cat`);
    git(root, 'config', 'filter.untrusted.driver.required', 'true');
    // Same size, new content: Git must hash the file, which runs the filter.
    writeFileSync(path.join(root, 'sample.txt'), 'afters\n'.slice(0, 7));
    git(root, 'status', '--porcelain=v1', '--', 'sample.txt');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    writeFileSync(path.join(root, 'sample.txt'), 'bofore\n');
    expect(await getFileStatus(root, path.join(root, 'sample.txt'))).toMatchObject({
      status: 'modified',
      insertions: 1,
      deletions: 1,
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('neutralizes a filter driver added after an earlier query', async () => {
    const marker = path.join(root, 'late-filter-marker');
    writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=late\n');
    expect((await getFolderChanges(root, root))?.paths).toEqual([{ path: '.gitattributes', status: 'untracked' }]);
    git(root, 'config', 'filter.late.clean', `node -e "require('fs').writeFileSync(process.argv[1], '')" ${JSON.stringify(marker)}; cat`);
    git(root, 'config', 'filter.late.required', 'true');
    writeFileSync(path.join(root, 'sample.txt'), 'bofore\n');
    expect((await getFolderChanges(root, root))?.paths).toContainEqual({ path: 'sample.txt', status: 'modified' });
    expect(existsSync(marker)).toBe(false);
  });

  it('honors trusted line-ending settings from the user configuration', async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'lingua-git-home-')));
    try {
      writeFileSync(path.join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\tfsmonitor = echo\n');
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      writeFileSync(path.join(root, 'lines.txt'), 'a\nb\n');
      git(root, 'add', '--', 'lines.txt');
      git(root, 'commit', '-m', 'lines');
      writeFileSync(path.join(root, 'lines.txt'), 'a\r\nc\r\n');
      expect(await getFileStatus(root, path.join(root, 'lines.txt'))).toMatchObject({
        status: 'modified',
        insertions: 1,
        deletions: 1,
      });
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it('opens a legitimate submodule without inspecting its configuration from the parent', async () => {
    // Construct a real absorbed submodule without the shell-based submodule
    // add/clone orchestration (which can outlive its parent on Windows).
    // The trust boundary under test is opening its gitdir pointer and gitlink.
    const moduleRoot = path.join(root, 'module');
    const gitDir = path.join(root, '.git', 'modules', 'module');
    mkdirSync(path.dirname(gitDir), { recursive: true });
    git(root, 'init', '-b', 'main', '--separate-git-dir', gitDir, moduleRoot);
    writeFileSync(path.join(moduleRoot, 'child.txt'), 'child\n');
    git(moduleRoot, 'add', '--', 'child.txt');
    git(moduleRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
    git(root, 'config', '--file', '.gitmodules', 'submodule.module.path', 'module');
    git(root, 'config', '--file', '.gitmodules', 'submodule.module.url', './module');
    git(root, 'add', '--', '.gitmodules', 'module');
    expect(readFileSync(path.join(moduleRoot, '.git'), 'utf8')).toContain('gitdir:');
    expect(git(root, 'ls-files', '--stage', '--', 'module')).toMatch(/^160000 /);
    expect(git(moduleRoot, 'rev-parse', '--show-superproject-working-tree').trim())
      .toBe(git(root, 'rev-parse', '--show-toplevel').trim());
    git(moduleRoot, 'config', 'core.fsmonitor', 'echo invoked > child-marker');
    expect(await detectGit(moduleRoot)).toMatchObject({ installed: true, repoRoot: git(moduleRoot, 'rev-parse', '--show-toplevel').trim() });
    expect(await getFileStatus(moduleRoot, path.join(moduleRoot, 'child.txt'))).toMatchObject({ status: 'clean' });
    expect(existsSync(path.join(moduleRoot, 'child-marker'))).toBe(false);
  });

  it('resolves nested project directories and legitimate worktrees with external metadata', async () => {
    mkdirSync(path.join(root, 'nested'));
    expect(await detectGit(path.join(root, 'nested'))).toMatchObject({ repoRoot: git(root, 'rev-parse', '--show-toplevel').trim() });
    const worktree = path.join(root, 'linked');
    git(root, 'worktree', 'add', '-b', 'linked', worktree);
    expect(readFileSync(path.join(worktree, '.git'), 'utf8')).toContain('gitdir:');
    expect(await detectGit(worktree)).toMatchObject({
      installed: true,
      repoRoot: git(worktree, 'rev-parse', '--show-toplevel').trim(),
      branch: 'linked',
    });
    expect(await getFileStatus(worktree, path.join(worktree, 'sample.txt'))).toMatchObject({
      status: 'clean',
    });
  });
});

describe('working-tree side of a diff', () => {
  it.skipIf(process.platform === 'win32')('does not read through a symlinked directory that leaves the repository', async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'lingua-git-outside-')));
    try {
      writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n');
      symlinkSync(outside, path.join(root, 'linked-dir'));
      expect(await getFileDiff(root, path.join(root, 'linked-dir', 'secret.txt'))).toEqual({
        originalContent: '',
        modifiedContent: '',
        truncated: false,
      });
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it('caps a large working-tree file at the diff budget', async () => {
    writeFileSync(path.join(root, 'sample.txt'), 'x'.repeat(200 * 1024));
    const diff = await getFileDiff(root, path.join(root, 'sample.txt'));
    expect(diff.truncated).toBe(true);
    expect(diff.modifiedContent).toHaveLength(64 * 1024);
    expect(diff.originalContent).toBe('before\n');
  });
});
