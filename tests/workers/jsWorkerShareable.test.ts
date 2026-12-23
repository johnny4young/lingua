// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { safeJsWorkerStructuredResult } from '../../src/renderer/workers/js-worker-shareable';

/** Share `variables` the way a notebook cell's result does. */
function share(variables: Record<string, unknown>): Record<string, unknown> {
  const result = safeJsWorkerStructuredResult({ stdout: ['kept'], sessionDelta: variables }) as {
    stdout: string[];
    sessionDelta: Record<string, unknown>;
  };
  expect(result.stdout).toEqual(['kept']);
  return result.sessionDelta;
}

function linkedList(length: number) {
  let head: { next: unknown } | null = null;
  for (let index = 0; index < length; index += 1) head = { next: head };
  return head;
}

const fn = () => 1;

describe('safeJsWorkerStructuredResult', () => {
  it('leaves functions, symbols and platform objects out of an object', () => {
    const url = new URL('https://a.dev/');
    const pending = Promise.resolve(1);
    expect(share({ fn, sym: Symbol('s'), url, pending, box: { fn, url, pending, x: 1 } })).toStrictEqual({
      box: { x: 1 },
    });
  });

  it('keeps the length of an array and the keys of a Map around what it rejects', () => {
    const url = new URL('https://a.dev/');
    expect(
      share({
        list: [url, { id: 1 }, fn, undefined, Promise.resolve(1)],
        map: new Map<string, unknown>([['a', 1n], ['b', url], ['c', fn]]),
      })
    ).toStrictEqual({
      list: [null, { id: 1 }, null, undefined, null],
      map: new Map<string, unknown>([['a', 1n], ['b', null], ['c', null]]),
    });
  });

  it('rejects a Set or Map key that would otherwise shrink the collection', () => {
    expect(
      share({
        set: new Set([1, fn]),
        keys: new Map([[fn, 1]]),
        nested: new Set([new Set([fn])]),
        box: { set: new Set([fn]), x: 1 },
        list: [new Set([fn]), 2],
        kept: new Set([1, 2]),
      })
    ).toStrictEqual({ box: { x: 1 }, list: [null, 2], kept: new Set([1, 2]) });
  });

  it('keeps built-in values whole beside a function', () => {
    const sparse = Object.assign(new Array(4), { 0: 1, 2: 3 });
    const shared = share({
      fn,
      when: new Date(0),
      re: /a/g,
      error: new TypeError('boom'),
      nan: Number.NaN,
      big: 10n,
      holes: sparse,
    });
    expect(shared).toEqual({
      when: new Date(0),
      re: /a/g,
      error: new TypeError('boom'),
      nan: Number.NaN,
      big: 10n,
      holes: sparse,
    });
    expect(shared.error).toBeInstanceOf(TypeError);
    expect(1 in (shared.holes as unknown[])).toBe(false);
  });

  it('copies class instances field by field, whatever tag they carry', () => {
    class Money {
      amount = 1;
      format = fn;
      get [Symbol.toStringTag]() {
        return 'Money';
      }
    }
    class Point {
      x = 1;
    }
    expect(share({ money: new Money(), point: new Point() })).toStrictEqual({
      money: { amount: 1 },
      point: { x: 1 },
    });
  });

  it('copies an Error that carries more than structured clone keeps as plain data', () => {
    class ApiError extends Error {
      status = 404;
      retry = fn;
    }
    const named = new Error('named');
    Object.defineProperty(named, 'name', { value: 'QuotaError' });
    const shared = share({
      errors: [new ApiError('nope')],
      named,
      wrapped: new Error('outer', { cause: new ApiError('inner') }),
      all: new AggregateError([new Error('one')], 'many'),
    });
    expect(shared).toMatchObject({
      errors: [{ name: 'Error', message: 'nope', status: 404, stack: expect.any(String) }],
      named: { name: 'QuotaError', message: 'named' },
      wrapped: { message: 'outer', cause: { message: 'inner', status: 404 } },
      all: { name: 'AggregateError', message: 'many', errors: [new Error('one')] },
    });
  });

  it('leaves out a built-in with added fields, which would arrive without them', () => {
    const buffer = Object.assign(new ArrayBuffer(1), { label: 'b' });
    const map = Object.assign(new Map(), { label: 'm' });
    const when = Object.assign(new Date(0), { label: 'd' });
    class Stamp extends Date {
      label = 's';
    }
    expect(share({ buffer, map, when, stamp: new Stamp(0), list: [buffer, 1] })).toStrictEqual({
      list: [null, 1],
    });
  });

  it('copies an own __proto__ field as a field', () => {
    const { parsed } = share({ fn, parsed: JSON.parse('{"__proto__":{"a":1}}') });
    expect(Object.keys(parsed as object)).toEqual(['__proto__']);
  });

  it('keeps references, cycles and buffers shared between variables', () => {
    const list: unknown[] = [1];
    const cyclic: Record<string, unknown> = { list };
    cyclic.self = cyclic;
    const buffer = new ArrayBuffer(4);
    const shared = share({ fn, list, cyclic, buffer, bytes: new Uint8Array(buffer, 1, 2) }) as {
      list: unknown;
      cyclic: Record<string, unknown>;
      buffer: ArrayBuffer;
      bytes: Uint8Array;
    };
    expect(shared.cyclic.self).toBe(shared.cyclic);
    expect(shared.cyclic.list).toBe(shared.list);
    expect(shared.bytes.buffer).toBe(shared.buffer);
    expect([shared.bytes.byteOffset, shared.bytes.length]).toEqual([1, 2]);
  });

  it('shares a deep value whole or not at all', () => {
    const shared = share({ fits: linkedList(690), deep: linkedList(2_000), sibling: 1 });
    expect(Object.keys(shared)).toEqual(['fits', 'sibling']);
    let length = 0;
    for (let node = shared.fits as { next: unknown } | null; node; node = node.next as typeof node) length += 1;
    expect(length).toBe(690);
  });

  it('counts the depth a variable has without the others', () => {
    const tail = linkedList(500);
    let head: unknown = tail;
    for (let index = 0; index < 500; index += 1) head = { next: head };
    expect(Object.keys(share({ tail, head }))).toEqual(['tail']);

    let cause: Error | undefined;
    for (let index = 0; index < 400; index += 1) cause = new Error('x', { cause });
    let boxed: unknown = cause;
    for (let index = 0; index < 400; index += 1) boxed = [boxed];
    expect(Object.keys(share({ cause, boxed }))).toEqual(['cause']);
  });

  it('leaves no half-made copy for another variable to pick up', () => {
    const tail = { value: 1 };
    const broken = {
      tail,
      list: [1, 2],
      get boom() {
        throw new Error('side effect');
      },
    };
    expect(share({ broken, alias: broken, list: broken.list, tail })).toStrictEqual({
      list: [1, 2],
      tail: { value: 1 },
    });
  });
});
