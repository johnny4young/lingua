// @vitest-environment node
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createDefaultIo, readStreamBounded } from '../../src/cli/io';

describe('readStreamBounded', () => {
  it('succeeds when payload equals maxBytes exactly', async () => {
    const stream = new PassThrough();
    const reading = readStreamBounded(stream, { maxBytes: 5 });
    stream.write('ab');
    stream.end('cde');
    await expect(reading).resolves.toBe('abcde');
  });

  it('rejects when payload exceeds maxBytes', async () => {
    const stream = new PassThrough();
    const reading = readStreamBounded(stream, { maxBytes: 4 });
    stream.write('abc');
    stream.write('de');
    await expect(reading).rejects.toThrow(/exceeded 4 byte limit/);
  });

  it('aborts when external AbortSignal fires', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const reading = readStreamBounded(stream, { signal: controller.signal });
    setTimeout(() => controller.abort(), 15);
    await expect(reading).rejects.toThrow(/aborted/);
  });

  it('aborts on inactivity timeout when no chunks arrive', async () => {
    const stream = new PassThrough();
    const reading = readStreamBounded(stream, { idleTimeoutMs: 25 });
    await expect(reading).rejects.toThrow(/timed out after 25 ms/);
  });

  it('resets inactivity timeout as chunks stream in', async () => {
    const stream = new PassThrough();
    const reading = readStreamBounded(stream, { idleTimeoutMs: 60 });
    setTimeout(() => stream.write('hello '), 20);
    setTimeout(() => stream.write('world'), 45);
    setTimeout(() => stream.end('!'), 70);
    await expect(reading).resolves.toBe('hello world!');
  });
});

describe('createDefaultIo().writeFile', () => {
  it('replaces the destination atomically without writing through hard links', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lingua-cli-io-'));
    try {
      const original = path.join(root, 'original.json');
      const destination = path.join(root, 'out.json');
      await writeFile(original, 'old', 'utf8');
      await link(original, destination);
      await createDefaultIo().writeFile(destination, 'new');
      expect(await readFile(destination, 'utf8')).toBe('new');
      expect(await readFile(original, 'utf8')).toBe('old');
      if (process.platform !== 'win32') {
        expect((await stat(destination)).mode & 0o777).toBe(0o600);
      }
      expect((await readdir(root)).sort()).toEqual(['original.json', 'out.json']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses symlink and directory destinations and leaves no temp file behind', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lingua-cli-io-'));
    try {
      const real = path.join(root, 'real.json');
      const linked = path.join(root, 'link.json');
      const dir = path.join(root, 'dir');
      await writeFile(real, 'keep', 'utf8');
      await symlink(real, linked);
      await mkdir(dir);
      await expect(createDefaultIo().writeFile(linked, 'new')).rejects.toMatchObject({ code: 'ELOOP' });
      await expect(createDefaultIo().writeFile(dir, 'new')).rejects.toMatchObject({ code: 'EISDIR' });
      expect(await readFile(real, 'utf8')).toBe('keep');
      expect((await readdir(root)).sort()).toEqual(['dir', 'link.json', 'real.json']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
