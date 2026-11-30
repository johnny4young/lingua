// @vitest-environment node
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readStreamBounded } from '../../src/cli/io';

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
