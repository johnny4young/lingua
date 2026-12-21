import type * as ChildProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spy = vi.hoisted(() => ({
  calls: [] as string[][],
}));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof ChildProcess>();
  const { promisify } = await import('node:util');
  const execFileReal = promisify(actual.execFile);
  const wrapped = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: (
      binary: string,
      args: string[],
      options?: ChildProcess.ExecFileOptions
    ) => {
      spy.calls.push([...args]);
      return execFileReal(binary, args, options);
    },
  });
  return { ...actual, default: { ...actual, execFile: wrapped }, execFile: wrapped };
});

vi.mock('electron', () => ({
  shell: { openPath: vi.fn().mockResolvedValue('') },
}));

function runRealGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'ignore',
  });
}

describe('getFileStatus real-git repoDirs & filter cache', () => {
  let repo = '';

  beforeEach(async () => {
    repo = mkdtempSync(path.join(tmpdir(), 'lingua-real-git-cache-'));
    runRealGit(repo, ['init']);
    writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
    runRealGit(repo, ['add', 'app.ts']);
    runRealGit(repo, ['commit', '-m', 'init']);
    spy.calls.length = 0;
    vi.resetModules();
    const mod = await import('../../src/main/git');
    mod.resetGitProbeCacheForTests();
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  const countSubcommand = (name: string): number =>
    spy.calls.filter(
      args => args.includes(name) && !args.includes('--global') && !args.includes('--system')
    ).length;

  it('reuses cached repo dirs and filter overrides across edits and invalidates on config or .git replacement', async () => {
    const { getFileStatus } = await import('../../src/main/git');
    const filePath = path.join(repo, 'app.ts');

    expect(await getFileStatus(repo, filePath)).toEqual({
      status: 'clean',
      insertions: 0,
      deletions: 0,
    });
    expect(countSubcommand('rev-parse')).toBe(1);
    expect(countSubcommand('config')).toBe(1);

    // Editing the file and staging touches .git/index.lock (dir mtime),
    // yet must still hit both repoDirsCache and filterOverrideCache.
    writeFileSync(filePath, 'export const v = 2;\n');
    runRealGit(repo, ['add', 'app.ts']);
    expect(await getFileStatus(repo, filePath)).toMatchObject({ status: 'modified' });
    expect(countSubcommand('rev-parse')).toBe(1);
    expect(countSubcommand('config')).toBe(1);

    // Modifying .git/config must invalidate filterOverrideCache without re-running rev-parse.
    writeFileSync(
      path.join(repo, '.git', 'config'),
      '\n[filter "demo"]\n\tclean = cat\n',
      { flag: 'a' }
    );
    expect(await getFileStatus(repo, filePath)).toMatchObject({ status: 'modified' });
    expect(countSubcommand('rev-parse')).toBe(1);
    expect(countSubcommand('config')).toBe(2);

    // Replacing .git without a watcher changes dir inode and forces a fresh rev-parse + config read.
    rmSync(path.join(repo, '.git'), { recursive: true, force: true });
    runRealGit(repo, ['init']);
    expect(await getFileStatus(repo, filePath)).toEqual({ status: 'untracked' });
    expect(countSubcommand('rev-parse')).toBe(2);
    expect(countSubcommand('config')).toBe(3);
  });
});
