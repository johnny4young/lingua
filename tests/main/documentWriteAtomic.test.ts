import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { writeAtomicDocument } from '../../src/main/ipc/fs/documentWrite';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('writeAtomicDocument', () => {
  let dir: string | null = null;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('returns conflict and leaves the disk file untouched when modified externally', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'const v = 1;\n', 'utf8');
    const openedHash = sha256('const v = 1;\n');

    // External tool modifies the file before save.
    writeFileSync(target, 'const v = 2; // formatted externally\n', 'utf8');

    const result = await writeAtomicDocument(target, 'const v = 3;\n', openedHash, async () => target);
    expect(result).toEqual({
      status: 'conflict',
      actualHash: sha256('const v = 2; // formatted externally\n'),
    });
    expect(readFileSync(target, 'utf8')).toBe('const v = 2; // formatted externally\n');
  });

  it('leaves the original file intact and cleans up the temp file if commit fails mid-write', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-fail-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'original content\n', 'utf8');
    const originalHash = sha256('original content\n');

    await expect(
      writeAtomicDocument(target, 'partial new content\n', originalHash, async () => {
        throw new Error('simulated mid-write failure');
      })
    ).rejects.toThrow('simulated mid-write failure');

    expect(readFileSync(target, 'utf8')).toBe('original content\n');
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it('supports code files larger than the 512 KiB notebook cap', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-large-'));
    const target = path.join(dir, 'big.ts');
    const initial = 'a'.repeat(600 * 1024);
    const updated = 'b'.repeat(600 * 1024);
    writeFileSync(target, initial, 'utf8');

    const result = await writeAtomicDocument(target, updated, sha256(initial), async () => target);
    expect(result).toEqual({ status: 'saved', hash: sha256(updated) });
    expect(readFileSync(target, 'utf8')).toBe(updated);
  });

  it.skipIf(process.platform === 'win32')('keeps the exact mode of an existing file', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-mode-'));
    const target = path.join(dir, 'run.sh');
    writeFileSync(target, 'old', 'utf8');
    // Group-write is what the usual umask would strip.
    chmodSync(target, 0o775);

    await writeAtomicDocument(target, 'new', sha256('old'), async () => target);
    expect(statSync(target).mode & 0o777).toBe(0o775);
  });

  it.skipIf(process.platform === 'win32')('creates a new file with the requested mode', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-new-'));
    const shared = path.join(dir, 'index.ts');
    const secret = path.join(dir, 'notes.linguanb');
    await writeAtomicDocument(shared, 'code', null, async () => shared, 0o666);
    await writeAtomicDocument(secret, '{}', null, async () => secret);
    expect(statSync(shared).mode & 0o777).toBe(0o666 & ~process.umask());
    expect(statSync(secret).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to replace a read-only file',
    async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-readonly-'));
      const target = path.join(dir, 'locked.ts');
      writeFileSync(target, 'old', 'utf8');
      chmodSync(target, 0o444);

      await expect(
        writeAtomicDocument(target, 'new', sha256('old'), async () => target)
      ).rejects.toMatchObject({ code: 'EACCES' });
      expect(readFileSync(target, 'utf8')).toBe('old');
      expect(readdirSync(dir)).toEqual(['locked.ts']);
    }
  );
});
