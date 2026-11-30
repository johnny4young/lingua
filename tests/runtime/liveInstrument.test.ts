// @vitest-environment node
import { Parser } from 'acorn';
import { describe, expect, it } from 'vitest';
import { instrumentForLive } from '@/runtime/liveInstrument';
import { injectJSLoopProtection } from '@/utils/loopProtection';

const parses = (code: string) =>
  expect(() =>
    Parser.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true })
  ).not.toThrow();

interface Trace {
  code: string;
  result: unknown;
  /** Probe lines, from calls and from stores alike. */
  lines: number[];
  events: string[];
  state: { pass: number; value: unknown; depth: number };
}

/**
 * Runs instrumented code with a recording tracker: every call into it is an
 * event, and each loop's next call comes `stride` passes after the last.
 */
function trace(source: string, stride = 1): Trace {
  const { code, loops } = instrumentForLive(source);
  const lines: number[] = [];
  const events: string[] = [];
  const state = {
    pass: 0,
    value: undefined as unknown,
    depth: 0,
    strides: loops.map(() => stride),
    slow: false,
    set line(line: number) {
      lines.push(line);
    },
  };
  const show = (value: unknown) => (value === undefined ? '' : `=${JSON.stringify(value)}`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function('__lingua_live', '__lingua_loop', '__lingua_pass', '__lingua_of', '__lingua_t', code);
  const result = fn(
    (line: number) => lines.push(line),
    (id: number, name?: string) => {
      events.push(`open ${id}${name ? ` ${name}` : ''}`);
      state.depth += 1;
      state.pass = 0;
      state.value = undefined;
      return stride;
    },
    (id: number, pass: number, value?: unknown) => {
      events.push(`pass ${id}:${pass}${show(value ?? (state.depth > 0 ? state.value : undefined))}`);
      return pass + stride;
    },
    (id: number, value: unknown) => {
      events.push(`of ${id}`);
      return value;
    },
    state
  );
  return { code, result, lines, events, state };
}

/** Plain and instrumented runs of `source` return the same value, for any stride. */
function sameResult(source: string): void {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const plain = (() => {
    try {
      return { value: new Function(source)() };
    } catch (error) {
      return { error: String(error) };
    }
  })();
  for (const stride of [1, 2, 3, 1000]) {
    let outcome: { value?: unknown; error?: string };
    try {
      const run = trace(source, stride);
      parses(run.code);
      outcome = { value: run.result };
      expect(run.state.depth, `${source} left a loop open`).toBe(0);
    } catch (error) {
      outcome = { error: String(error) };
    }
    expect(outcome, `${source} with stride ${stride}`).toEqual(plain);
  }
}

describe('instrumentForLive', () => {
  it('probes each statement that can take time, on its own line, and keeps the line count', () => {
    const source = ['const a = Number("1");', 'function f(x) {', '  const y = Math.abs(x);', '  return String(y);', '}', 'f(a);', 'const b = a + 1;', 'if (b > 1) f(b);'].join('\n');
    const { code, lines } = trace(source);
    expect(code.split('\n')).toHaveLength(8);
    // Line 7 has no call, so it cannot hold the run; line 8's test has none either, its body runs f again.
    expect(lines).toEqual([1, 6, 3, 4, 3, 4]);
  });

  it('writes probes inside a tracked loop as stores, and calls outside it', () => {
    const source = ['for (const v of [1, 2]) {', '  String(v);', '}', 'String(3);'].join('\n');
    const { code, lines } = trace(source);
    expect(code).toMatch(/__lingua_t\.slow \? __lingua_live\(2\) : \(__lingua_t\.line = 2\); String\(v\)/);
    expect(code).toMatch(/__lingua_live\(4\); String\(3\)/);
    expect(lines).toEqual([1, 2, 2, 4]);
  });

  it('opens and closes a loop that calls out, with its pass and variable in the state each pass', () => {
    const source = ['const seen = [];', 'for (const name of ["api", "db", "worker"]) {', '  seen.push(name);', '}', 'return seen;'].join('\n');
    const { events, result, state } = trace(source, 2);
    expect(result).toEqual(['api', 'db', 'worker']);
    expect(events).toEqual(['open 0 name', 'of 0', 'pass 0:2="db"']);
    expect(state).toMatchObject({ depth: 0, pass: 0 });
  });

  it('runs a loop that never calls out without opening it, reporting the exact pass and variable at each call', () => {
    const counted = trace('let n = 0;\nfor (let i = 10; i < 17; i++) n += i;\nreturn n;', 3);
    expect(counted.result).toBe(91);
    expect(counted.events).toEqual(['pass 0:3=12', 'pass 0:6=15']);
    const down = trace('let n = 0;\nfor (let i = 5; i >= 0; i -= 1) n += i;\nreturn n;', 2);
    // The bound falls inside the last chunk, so the loop's own test ends it with no call.
    expect(down.events).toEqual(['pass 0:2=4', 'pass 0:4=2']);
    const general = trace('let n = 0, i = 0;\nwhile (i < 7) { n += i; i += 2; }\nreturn n;', 2);
    expect(general.result).toBe(12);
    expect(general.events).toEqual(['pass 0:2', 'pass 0:4']);
    const threshold = trace('let n = 0;\ndo { n++; } while (n < 5);\nreturn n;', 2);
    expect(threshold.events).toEqual(['pass 0:2', 'pass 0:4']);
  });

  it('reads a loop behind loop protection as one that never calls out', () => {
    const source = injectJSLoopProtection('let t = 0;\nfor (let i = 0; i < 30; i++) {\n  t += i;\n}\nreturn t;', 100);
    const { code, result, events } = trace(source, 8);
    expect(result).toBe(435);
    expect(code).toMatch(/for \(; i < __lingua_m\d; {2}i\+\+\) \{ \{ if\(\+\+__lp0>100\)/);
    expect(events).toEqual(['pass 0:8=7', 'pass 0:16=15', 'pass 0:24=23']);
    expect(() => trace(injectJSLoopProtection('for (let i = 0; i < 300; i++) {\n}', 100), 8)).toThrow(/Loop exceeded 100 iterations/);
  });

  it('narrows only a bound that is a number literal or lexically const in scope', () => {
    const counted = (source: string) => /__lingua_m0/.test(instrumentForLive(source).code);
    expect(counted('const n = 9;\nfor (let i = 0; i < n; i++) {}')).toBe(true);
    expect(counted('let n = 9;\nfor (let i = 0; i < n; i++) {}')).toBe(false);
    // An unrelated function parameter does not poison the outer lexical const.
    expect(counted('const n = 9;\nfunction g(n) {}\nfor (let i = 0; i < n; i++) {}')).toBe(true);
    // Inside a function whose parameter shadows `n`, `n` is not const.
    expect(counted('const n = 9;\nfunction g(n) { for (let i = 0; i < n; i++) {} }')).toBe(false);
    // A const inside another function must not leak to an undeclared global bound.
    expect(counted('function other() { const limit = 9; }\nfor (let i = 0; i < limit; i++) {}')).toBe(false);
    expect(counted('for (let i = 0; i < limit; i++) {}')).toBe(false);
  });

  it('narrows the bound of a counted loop so a pass does no extra work', () => {
    const { code } = trace('let t = 0;\nconst n = 9;\nfor (let i = 0; i < n; i++) {\n  t += i;\n}\nreturn t;');
    expect(code).toMatch(/for \(; i < __lingua_m0; {2}i\+\+\) \{ \{/);
    expect(code).not.toMatch(/__lingua_p0/);
  });

  it('keeps the loop semantics of every chunked and counted shape', () => {
    const corpus = [
      'let s = 0; for (let i = 0; i < 25; i++) { if (i === 3) continue; if (i === 20) break; s += i; } return s;',
      'let s = 0; outer: for (let i = 0; i < 6; i++) { for (let j = 0; j < 6; j++) { if (j > i) continue outer; if (i === 5) break outer; s += j; } } return s;',
      'let s = 0; a: b: for (let i = 0; i < 9; i++) { for (let j = 0; j < 3; j++) { if (j === 1) continue a; if (i === 7) break b; s += i; } } return s;',
      'let s = 0; for (let i = 0; i <= 10; i++) s += i; return s;',
      'let s = 0; for (let i = 10; i > -4; i--) s += i; return s;',
      'let s = 0; for (var i = 3; i >= -3; --i) s += i * i; return s + i;',
      'let s = 0; const n = "8"; for (let i = 0; i < n; i++) s += i; return s;',
      'let s = 0, reads = 0; const n = { valueOf() { reads++; return 5; } }; for (let i = 0; i < n; i++) s += i; return [s, reads];',
      'let s = 0; const n = NaN; for (let i = 0; i < n; i++) s += i; return s;',
      'let s = 0; for (let i = 0; i < 2.5; i++) s += i; return s;',
      'let s = 0; let i = 0; for (;;) { if (++i > 12) break; s += i; } return s;',
      'let s = 0; for (let i = 0, j = 10; i < j; i++, j--) s += j - i; return s;',
      'let s = 0, n = 0; while (n < 30) { n++; if (n % 4) continue; s += n; } return s;',
      'let s = 0, n = 0; while ((n += 3) < 40) s += n; return s;',
      'let s = 0; for (let i = 0; i < 5; i++) { switch (i) { case 2: break; default: s += i; } } return s;',
      'let s = 0; for (let i = 0; i < 9; i++) { let i2 = i * 2; { let i = 1; s += i + i2; } } return s;',
      'function f() { for (let i = 0; i < 50; i++) { if (i === 17) return i; } return -1; } return f();',
      'try { for (let i = 0; i < 9; i++) { if (i === 4) throw new Error("at " + i); } } catch (e) { return e.message; }',
      'let s = 0; for (let i = 0; i < 4; i++) { label: { if (i === 2) break label; s += i; } } return s;',
      'const fns = []; for (let i = 0; i < 3; i++) fns.push(() => i); return fns.map(f => f());',
      'const fns = []; for (let i = 0; i < 3; i++) { const k = i; fns[k] = function () { return i * 10; }; } return fns.map(f => f());',
      'let s = 0; for (let i = 0; i < 6; i++) { i++; s += i; } return s;',
      'let s = 0; for (let k in { a: 1, b: 2, c: 3 }) s += k.length; return s;',
      'let s = 0; for (const [a, b] of [[1, 2], [3, 4]]) s += a * b; return s;',
      'let s = 0, n = 0; do { s += n; } while (++n < 6); return s;',
      'let s = 0; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) s += i * j * k; return s;',
      'let s = 0; for (let i = 0; i < 4; i++) { let j = 0; while (j < i) { s += j; j++; } } return s;',
      'let s = 0; for (let i = 0; i < 1; i++) for (;;) { s++; if (s > 4) break; } return s;',
      'let s = 0; for (let i = 0; i < 5; i++) { const t = `${i}${"}"}`; s += t.length; } return s;',
      'let s = 0;\nfor (let i = 0;\n  i < 4;\n  i++) {\n  s += i;\n}\nreturn s;',
      'let s = 0; for (let i = 0; i < 3; i++) /* ) */ s += i; return s;',
      'let s = 0; for (let i = 0; i < 3; (i++)) /* ( */ s += i; return s;',
      'let s = 0; const o = { valueOf() { i += 10; return 1; } }; for (var i = 0; i < 100; i++) s += o; return [s, i];',
      'let s = 0, n = 10; const o = { get x() { n = 3; return 1; } }; for (let i = 0; i < n; i++) s += o.x; return s;',
      'function f(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; } return f(9);',
    ];
    for (const source of corpus) sameResult(source);
  });

  it('puts the state of the enclosing loop back when an inner loop breaks, returns or throws out', () => {
    const source = [
      'function inner(n) { for (const x of [1, 2, 3]) { if (x === n) return x; } }',
      'const out = [];',
      'for (const v of ["a", "b"]) {',
      '  for (const w of [1, 2]) { out.push(w); if (w === 1) break; }',
      '  try { for (const w of [1]) { out.push(w); throw new Error(); } } catch {}',
      '  inner(2);',
      '  out.push(__lingua_t.pass + ":" + __lingua_t.value + ":" + __lingua_t.depth);',
      '}',
      'return out;',
    ].join('\n');
    const { result, state } = trace(source);
    expect(result).toEqual([1, 1, '1:a:1', 1, 1, '2:b:1']);
    expect(state.depth).toBe(0);
  });

  it('keeps a parenthesized sequence as the iterable of a for-of', () => {
    sameResult('const seen = [];\nfor (const v of ([0], [1, 2])) seen.push(v);\nreturn seen;');
  });

  it('does not track loops of async functions or generators, but still probes their lines', () => {
    const source = ['async function a() {', '  for (const x of [1]) await x;', '}', 'function* g() {', '  for (const x of [1]) yield x;', '}', '[...g()];', 'a();'].join('\n');
    const { events, lines, code } = trace(source);
    expect(events).toEqual([]);
    expect(code).not.toMatch(/__lingua_t\.line/);
    expect(lines).toEqual(expect.arrayContaining([2, 5, 7, 8]));
  });

  it('skips injected statements and lines past the source', () => {
    const source = 'var __lp0=0; for (let i = 0; i < 1; i++) { if(++__lp0>10) throw new Error("x"); __mc_tick(1); const a = String(i); }\n__lingua_capture_scope({});';
    const { code } = instrumentForLive(source, { maxLine: 1 });
    expect(code).not.toMatch(/__lingua_live\(1\); var __lp0/);
    expect(code).not.toMatch(/line = \d+; if\(\+\+__lp0/);
    expect(code).not.toMatch(/line = \d+; __mc_tick/);
    expect(code).not.toMatch(/__lingua_live\(2\)/);
    expect(code).toMatch(/\(__lingua_t\.line = 1\); const a = String\(i\);/);
  });

  it('throws on malformed code like the other instrumenters', () => {
    expect(() => instrumentForLive('for (')).toThrow();
  });
});
