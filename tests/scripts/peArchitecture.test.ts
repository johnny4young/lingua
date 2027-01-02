import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readPeMachine } from '../../scripts/lib/peArchitecture.mjs';
import { createPeBinaryFixture } from './peFixture';

const dirs: string[] = [];

async function writeTempBinary(name: string, content: Buffer) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-pe-arch-'));
  dirs.push(dir);
  const filePath = path.join(dir, name);
  await writeFile(filePath, content);
  return filePath;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('readPeMachine', () => {
  it('identifies x64 and arm64 PE binaries', async () => {
    const x64Path = await writeTempBinary('x64.exe', createPeBinaryFixture('x64'));
    const arm64Path = await writeTempBinary('arm64.exe', createPeBinaryFixture('arm64'));

    await expect(readPeMachine(x64Path)).resolves.toBe('x64');
    await expect(readPeMachine(arm64Path)).resolves.toBe('arm64');
  });

  it('rejects malformed PE files whose e_lfanew overlaps IMAGE_DOS_HEADER', async () => {
    const buffer = Buffer.alloc(0x40, 0);
    buffer[0] = 0x4d; // 'M'
    buffer[1] = 0x5a; // 'Z'
    buffer.write('PE\0\0', 2, 'ascii');
    buffer.writeUInt16LE(0xaa64, 6);
    buffer.writeUInt32LE(2, 0x3c);

    const malformedPath = await writeTempBinary('malformed.exe', buffer);
    await expect(readPeMachine(malformedPath)).rejects.toThrow(/PE header offset/u);
  });

  it('rejects non-PE files and unsupported machine words', async () => {
    const notPePath = await writeTempBinary('plain.bin', Buffer.from('not a pe binary'));
    const unknownArchPath = await writeTempBinary('x86.exe', createPeBinaryFixture('unknown'));

    await expect(readPeMachine(notPePath)).rejects.toThrow(/missing MZ header/u);
    await expect(readPeMachine(unknownArchPath)).rejects.toThrow(/Unsupported PE machine 0x014c/u);
  });
});
