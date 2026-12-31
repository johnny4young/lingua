import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeNewFiles } from '../../src/main/ipc/fs/newFiles';

const UNWRITABLE = 'x'.repeat(300);

describe('writeNewFiles', () => {
  let base: string;
  let root: string;
  let theirs: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'lingua-new-files-')));
    root = path.join(base, 'project');
    theirs = path.join(base, 'theirs');
    await mkdir(root);
    await mkdir(theirs);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** Writes the paths; what `during` does happens before the last one. */
  function write(paths: string[], during: () => void): Promise<void> {
    function* files() {
      for (const [index, name] of paths.entries()) {
        if (index === paths.length - 1) during();
        yield { path: name, bytes: Buffer.from('imported') };
      }
    }
    return writeNewFiles(root, files());
  }

  const linkFolder = (target: string, link: string) =>
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

  it('removes everything it created when a file cannot be written', async () => {
    await expect(write(['src/lib/a.txt', 'b.txt', UNWRITABLE], () => {})).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  describe('while it removes many files', () => {
    const names = Array.from({ length: 200 }, (_, index) => `src/${index}.txt`);

    /** Calls `onTurn` with the files left, on every turn of the event loop. */
    async function failWatching(onTurn: (left: number) => void): Promise<void> {
      let turn: NodeJS.Immediate | undefined;
      const watch = () => {
        const src = path.join(root, 'src');
        onTurn(existsSync(src) ? readdirSync(src).length : 0);
        turn = setImmediate(watch);
      };
      await expect(
        write([...names, UNWRITABLE], () => {
          turn = setImmediate(watch);
        })
      ).rejects.toThrow();
      clearImmediate(turn);
    }

    it('lets other work run, and answers only at the end', async () => {
      const seen = new Set<number>();
      await failWatching(left => seen.add(left));
      expect(await readdir(root)).toEqual([]);
      expect(seen.size).toBeGreaterThan(names.length / 2);
    });

    it('stops at a folder that is swapped halfway', async () => {
      for (const name of names) await writeFile(path.join(theirs, path.basename(name)), 'theirs');
      let swapped = false;
      await failWatching(left => {
        if (swapped || left > names.length / 2) return;
        swapped = true;
        renameSync(path.join(root, 'src'), path.join(base, 'moved'));
        linkFolder(theirs, path.join(root, 'src'));
      });
      expect(swapped).toBe(true);
      expect(await readdir(theirs)).toHaveLength(names.length);
      expect((await readdir(path.join(base, 'moved'))).length).toBeGreaterThan(0);
    });
  });

  it('deletes nothing through a created folder that became a link', async () => {
    await writeFile(path.join(theirs, 'a.txt'), 'theirs');
    await expect(
      write(['src/a.txt', UNWRITABLE], () => {
        renameSync(path.join(root, 'src'), path.join(base, 'moved'));
        linkFolder(theirs, path.join(root, 'src'));
      })
    ).rejects.toThrow();
    expect(await readFile(path.join(theirs, 'a.txt'), 'utf8')).toBe('theirs');
  });

  it('leaves a created folder that was moved and linked back', async () => {
    const moved = path.join(base, 'moved');
    await expect(
      write(['src/a.txt', UNWRITABLE], () => {
        renameSync(path.join(root, 'src'), moved);
        linkFolder(moved, path.join(root, 'src'));
      })
    ).rejects.toThrow();
    expect(await readdir(moved)).toEqual(['a.txt']);
  });

  it('leaves a file that another program put in place of a created one', async () => {
    const theirFile = path.join(theirs, 'a.txt');
    await writeFile(theirFile, 'their text');
    await expect(
      write(['a.txt', 'b.txt', UNWRITABLE], () => renameSync(theirFile, path.join(root, 'a.txt')))
    ).rejects.toThrow();
    expect(await readdir(root)).toEqual(['a.txt']);
    expect(await readFile(path.join(root, 'a.txt'), 'utf8')).toBe('their text');
  });

  it('leaves a created folder that has something else inside', async () => {
    await expect(
      write(['src/a.txt', UNWRITABLE], () => writeFileSync(path.join(root, 'src/mine.txt'), ''))
    ).rejects.toThrow();
    expect(await readdir(path.join(root, 'src'))).toEqual(['mine.txt']);
  });

  it.each(['src/b.txt', 'src/lib/b.txt'])(
    'writes nothing through a folder that was swapped: %s',
    async last => {
      for (const swap of [
        () => linkFolder(theirs, path.join(root, 'src')),
        () => mkdirSync(path.join(root, 'src')),
      ]) {
        await rm(root, { recursive: true, force: true });
        await mkdir(root);
        await rm(path.join(base, 'moved'), { recursive: true, force: true });
        await expect(
          write(['src/a.txt', last], () => {
            renameSync(path.join(root, 'src'), path.join(base, 'moved'));
            swap();
          })
        ).rejects.toThrow('A folder changed while importing');
        expect(await readdir(theirs)).toEqual([]);
        expect(await readdir(path.join(root, 'src'))).toEqual([]);
      }
    }
  );

  it('writes nothing when the root itself was swapped', async () => {
    await expect(
      write(['a.txt', 'b.txt'], () => {
        renameSync(root, path.join(base, 'moved'));
        linkFolder(theirs, root);
      })
    ).rejects.toThrow('A folder changed while importing');
    expect(await readdir(theirs)).toEqual([]);
  });

  it('does not follow a link that was in the root before', async () => {
    linkFolder(theirs, path.join(root, 'src'));
    await expect(write(['src/a.txt'], () => {})).rejects.toThrow();
    expect(await readdir(theirs)).toEqual([]);
  });
});
