import { createSourcePositionMapper } from '../../src/shared/sourcePosition';
import { describe, expect, it } from 'vitest';
import { instrumentForDebugger } from '@/runtime/debuggerInstrument';

describe('instrumentForDebugger ', () => {
  it('injects __lingua_dbg_yield before each top-level statement', () => {
    const result = instrumentForDebugger(
      `const a = 1;\nconst b = 2;\nconst c = a + b;\n`
    );
    expect(result.code).toContain('__lingua_dbg_yield(1');
    expect(result.code).toContain('__lingua_dbg_yield(2');
    expect(result.code).toContain('__lingua_dbg_yield(3');
    expect(result.instrumentedLines).toEqual([1, 2, 3]);
  });

  it('passes the last line of a statement that spans several lines', () => {
    const result = instrumentForDebugger(`const a = 1;\nconst total = [1, 2].reduce(\n  (sum, n) => sum + n,\n  0\n);\n`);
    expect(result.code).toMatch(/__lingua_dbg_yield\(1, \(\) => [^\n]*\}\)\(\), 1, "\[\{\\"name\\":\\"a\\"[^\n]*total[^\n]*\]"\)\);/);
    expect(result.code).toMatch(/__lingua_dbg_yield\(2, \(\) => [^\n]*, 5, "\[\{\\"name\\":\\"total\\",\\"kind\\":\\"const\\",\\"line\\":2\}\]"\)\);/);
  });

  it('stops the span where a debuggable function starts, so its body is reached only when called', () => {
    const result = instrumentForDebugger(`const twice = (n) => {\n  return n * 2;\n};\n`);
    expect(result.code).toMatch(/__lingua_dbg_yield\(1, \(\) => [^\n]*\}\)\(\), 1, "\[\{\\"name\\":\\"twice\\",\\"kind\\":\\"const\\",\\"line\\":1\}\]"\)\);/);
    expect(result.code).toMatch(/__lingua_dbg_yield\(2, /);
  });

  it('yields inside nested control-flow blocks and falls back to reach only in non-awaitable callbacks', () => {
    const result = instrumentForDebugger(
      ['for (const x of [1]) {', '  if (x) {', '    [x].map((y) => {', '      return y;', '    });', '  }', '}'].join('\n')
    );
    // The loop header and nested block statements each yield with enclosing loop bindings.
    expect(result.code).toContain('__lingua_dbg_at(await __lingua_dbg_yield(1, () => ({})));');
    expect(result.code).toContain('await __lingua_dbg_yield(2, () =>');
    expect(result.code).toContain('__lingua_dbg_locals["x"] = x');
    expect(result.code).toContain('await __lingua_dbg_yield(3, () =>');
    // A plain callback has no debugger frame, so it keeps a frame-less reach call.
    expect(result.code).toContain('__lingua_dbg_reach(4, 4, 0);');
    expect(result.instrumentedLines).toEqual([1, 2, 3]);
  });

  it('marks class method and generator bodies, never hoisted declarations or directives', () => {
    const result = instrumentForDebugger(
      ['class Stack {', '  push(x) {', "    'use strict';", '    return x;', '  }', '}', 'function* gen() {', '  yield 1;', '}'].join('\n')
    );
    expect(result.code).toContain('__lingua_dbg_reach(4, 4, 0);');
    expect(result.code).toContain('__lingua_dbg_reach(8, 8, 0);');
    expect(result.code).not.toContain('__lingua_dbg_reach(3,');
    expect(result.code).not.toContain('__lingua_dbg_reach(1,');
    expect(result.code).not.toContain('__lingua_dbg_reach(7,');
  });

  it('promotes local sync functions so Step Into can pause inside them', () => {
    // Multi-line function so the declaration and body are clearly
    // separated. Line 1 is the FunctionDeclaration header (skipped);
    // line 2 is the inner return statement; lines 4 and 5 are call
    // sites, including an expression statement that starts at column 0.
    const result = instrumentForDebugger(
      `function add(a, b) {\n  return a + b;\n}\nconst x = add(1, 2);\nadd(3, 4);\n`
    );
    expect(result.instrumentedLines).toEqual([2, 4, 5]);
    expect(result.code).toContain('async function add');
    // Each awaited call resumes in the frame that made it and unboxes the promoted return.
    expect(result.code).toContain('const x = __lingua_dbg_unbox(__lingua_dbg_at(await add(1, 2), 1));');
    expect(result.code).toContain('__lingua_dbg_unbox(__lingua_dbg_at(await add(3, 4), 1));');
    expect(result.code).toContain('__lingua_dbg_yield(4');
    expect(result.code).toContain('__lingua_dbg_yield(5');
    expect(result.code).not.toContain('await await __lingua_dbg_yield');
    // The first statement of the program (FunctionDeclaration on line 1)
    // gets no yield because it's a hoisted declaration.
    const yieldsAtLine1 = (result.code.match(/__lingua_dbg_yield\(1,/g) ?? []).length;
    expect(yieldsAtLine1).toBe(0);
    expect(result.code).toContain('__lingua_dbg_yield(2');
  });

  it('descends into async function bodies and tracks frame push/pop', () => {
    const result = instrumentForDebugger(
      `async function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\nawait add(1, 2);\n`
    );
    expect(result.instrumentedLines).toContain(2);
    expect(result.instrumentedLines).toContain(3);
    expect(result.instrumentedLines).toContain(5);
    expect(result.code).toContain('const __lingua_dbg_f = __lingua_dbg_frame("add", 1);');
    expect(result.code).toContain('__lingua_dbg_pop(__lingua_dbg_f);');
    // Each yield and reach names its own invocation's frame; the top level names none.
    expect(result.code).toMatch(/__lingua_dbg_yield\(3, [^\n]*, 3, undefined, __lingua_dbg_f\)\);/);
    expect(result.code).toMatch(/__lingua_dbg_yield\(5, \(\) => [^\n]*\);\n/);
    expect(result.code).not.toMatch(/__lingua_dbg_yield\(5, [^\n]*__lingua_dbg_f/);
  });

  it('resumes the awaiting frame after every await, never from a parameter or a body without a frame', () => {
    const result = instrumentForDebugger(
      ['async function job(ms) {', '  const v = helper(await wait(ms)) + 1;', '  return v;', '}', 'function helper(x) {', '  return x;', '}', 'const run = async (x) => await job(x);', 'await job(1);'].join('\n')
    );
    expect(result.code).toContain('__lingua_dbg_unbox(__lingua_dbg_at(await helper(__lingua_dbg_at(await wait(ms), __lingua_dbg_f)), __lingua_dbg_f)) + 1;');
    expect(result.code).toContain('const run = async (x) => await job(x);');
    expect(result.code).toContain('__lingua_dbg_at(await job(1), 1);');
  });

  it('passes the frame token to nested yields inside a body that owns a frame and omits it on top-level/callbacks', () => {
    const result = instrumentForDebugger(
      ['async function load(ids) {', '  for (const id of ids) {', '    if (id) {', '      [id].map((x) => {', '        return x;', '      });', '    }', '  }', '}', 'if (true) {', '  await load([1]);', '}'].join('\n')
    );
    expect(result.code).toMatch(/__lingua_dbg_yield\(3, [^\n]*, 3, undefined, __lingua_dbg_f\)\);/);
    expect(result.code).toContain('__lingua_dbg_reach(5, 5, 0);');
    expect(result.code).toMatch(/__lingua_dbg_yield\(11, [^\n]*\);\n__lingua_dbg_at\(await load\(\[1\]\), 1\);/);
  });

  it('gives a function in a parameter default its inferred name and frame token for nested yields', () => {
    const result = instrumentForDebugger(['function f(cb = async () => {', '  if (true) {', '    console.log(1);', '  }', '}) {', '  return cb();', '}', 'await f();'].join('\n'));
    expect(result.code).toMatch(/cb = async \(\) => \{\nconst __lingua_dbg_f = __lingua_dbg_frame\("cb", 1\);[^]*__lingua_dbg_yield\(3, [^\n]*__lingua_dbg_f\)\);/);
  });

  it('instruments nested try/catch/finally, while, switch, and single-statement branches', () => {
    const result = instrumentForDebugger(
      [
        'let total = 0;',
        'while (total < 1) {',
        '  try {',
        '    switch (total) {',
        '      case 0:',
        '        total += 1;',
        '        break;',
        '    }',
        '  } catch (err) {',
        '    console.error(err);',
        '  } finally {',
        '    total += 0;',
        '  }',
        '}',
        'if (total > 0) total += 1;',
      ].join('\n')
    );
    expect(result.instrumentedLines).toEqual([1, 2, 3, 4, 6, 7, 10, 12, 15]);
    expect(result.code).toContain('__lingua_dbg_locals["err"] = err');
    expect(result.code).toContain('if (total > 0) { __lingua_dbg_at(await __lingua_dbg_yield(15');
  });

  it('infers variable and property names for arrow functions in debugger frame headers', () => {
    const result = instrumentForDebugger(
      ['const compute = (n) => {', '  return n + 1;', '};', 'const obj = { run: async () => {', '  return 1;', '} };', 'compute(1);'].join('\n')
    );
    expect(result.code).toContain('__lingua_dbg_frame("compute", 1)');
    expect(result.code).toContain('__lingua_dbg_frame("run", 4)');
  });

  it('keeps TDZ locals from blanking the whole locals snapshot', () => {
    const result = instrumentForDebugger(
      `const ready = true;\nconsole.log(ready);\nlet later = 1;\n`
    );
    expect(result.code).toContain('try { __lingua_dbg_locals["ready"] = ready; } catch {}');
    expect(result.code).toContain('try { __lingua_dbg_locals["later"] = later; } catch {}');
    expect(result.code).not.toContain('typeof later');
  });

  it('passes each yield the const, let and class declarations not run yet, never a var or parameter', () => {
    const result = instrumentForDebugger(
      `function f(a) {\n  var v = 1;\n  const c = a; let { l } = { l: 2 };\n  class K {}\n  return [c, l, K, v];\n}\nf(1);\n`
    );
    expect(result.code).toContain(
      ', 2, "[{\\"name\\":\\"c\\",\\"kind\\":\\"const\\",\\"line\\":3},{\\"name\\":\\"l\\",\\"kind\\":\\"let\\",\\"line\\":3},{\\"name\\":\\"K\\",\\"kind\\":\\"class\\",\\"line\\":4}]", __lingua_dbg_f));'
    );
    // The second statement on line 3 still waits on its own declaration, not on the one before it.
    expect(result.code).toContain(', 3, "[{\\"name\\":\\"l\\",\\"kind\\":\\"let\\",\\"line\\":3},{\\"name\\":\\"K\\",\\"kind\\":\\"class\\",\\"line\\":4}]", __lingua_dbg_f));');
    expect(result.code).toMatch(/__lingua_dbg_yield\(5, [^\n]*\}\)\(\), 5, undefined, __lingua_dbg_f\)\);/);
    expect(result.code).not.toContain('\\"name\\":\\"v\\"');
    expect(result.code).not.toContain('\\"name\\":\\"a\\"');
  });

  it('tracks assignment-created globals so later pauses can inspect them', () => {
    const result = instrumentForDebugger(
      `console.log("hello");\ni = "1";\nconsole.log(i + 1);\n`
    );
    expect(result.code).toContain('try { __lingua_dbg_locals["i"] = i; } catch {}');
  });

  it('produces a non-empty source map', () => {
    const result = instrumentForDebugger(`const a = 1;\n`);
    expect(result.map).toBeTruthy();
    expect(result.map).toContain('"version"');
  });

  it('maps generated debug lines back to source lines for console output', () => {
    const result = instrumentForDebugger(`console.log("hello");\nconst value = 1;\n`);
    const map = createSourcePositionMapper([result.map]);
    for (const [needle, line] of [['console.log', 1], ['const value', 2]] as const) {
      const index = result.code.indexOf(needle);
      const prefix = result.code.slice(0, index).split('\n');
      expect(map({ line: prefix.length, column: prefix.at(-1)!.length + 1 })).toEqual({ line, column: 1 });
    }
  });

  it('uses a custom helper name when provided', () => {
    const result = instrumentForDebugger(`const a = 1;\n`, {
      yieldHelperName: '__custom_yield',
    });
    expect(result.code).toContain('__custom_yield(1');
  });

  it('throws SyntaxError on malformed input', () => {
    expect(() => instrumentForDebugger(`const a = ;`)).toThrow();
  });

  it('handles async functions and top-level await', () => {
    const result = instrumentForDebugger(
      `await Promise.resolve();\nconst x = await fetch('/');\n`
    );
    expect(result.instrumentedLines).toEqual([1, 2]);
  });

  describe('TS source-map composition', () => {
    // Each JS line N maps to source line N+1 in the original TS source.
    // VLQ "AACA" decodes to deltas (genCol 0, srcIdx 0, srcLine 1, srcCol 0).
    // First segment lands on (0, 0, 1, 0); subsequent `;AACA` segments
    // advance srcLine by another +1 each. 1-indexed API lookups for
    // generated lines 1/2/3 therefore return source lines 2/3/4.
    const SHIFT_MAP_BY_ONE = JSON.stringify({
      version: 3,
      sources: ['original.ts'],
      sourcesContent: [
        'type X = number;\nconst a = 1;\nconst b = 2;\nconst c = a + b;\n',
      ],
      mappings: 'AACA;AACA;AACA',
    });

    it('translates AST line numbers to user-source line numbers via inputMap', () => {
      const js = `const a = 1;\nconst b = 2;\nconst c = a + b;\n`;
      const result = instrumentForDebugger(js, { inputMap: SHIFT_MAP_BY_ONE });
      // Recorded lines are the TS coordinates the user sees in Monaco.
      expect(result.instrumentedLines).toEqual([2, 3, 4]);
      // Yield helper calls embed the translated line as the first arg.
      expect(result.code).toContain('__lingua_dbg_yield(2,');
      expect(result.code).toContain('__lingua_dbg_yield(3,');
      expect(result.code).toContain('__lingua_dbg_yield(4,');
      // The JS line numbers must NOT appear in the yields (otherwise a
      // TS breakpoint on line 2 would never match — it would be looking
      // for "1" instead of "2").
      expect(result.code).not.toMatch(/__lingua_dbg_yield\(1,/);
    });

    it('falls back to JS line numbers when inputMap is malformed', () => {
      const js = `const a = 1;\nconst b = 2;\n`;
      const result = instrumentForDebugger(js, { inputMap: 'this is not a source map' });
      // Translator returned passthrough; behavior matches the no-map path.
      expect(result.instrumentedLines).toEqual([1, 2]);
    });

    it('passes through when inputMap is omitted (pure JS path)', () => {
      const js = `const a = 1;\nconst b = 2;\n`;
      const result = instrumentForDebugger(js);
      expect(result.instrumentedLines).toEqual([1, 2]);
    });

    it('translates async function frame headers to user-source lines', () => {
      // Async function declared on JS line 1 → TS line 2.
      const js = `async function add(a, b) {\n  return a + b;\n}\nawait add(1, 2);\n`;
      const result = instrumentForDebugger(js, { inputMap: SHIFT_MAP_BY_ONE });
      // Frame header is emitted with the translated function line.
      expect(result.code).toContain('__lingua_dbg_frame("add", 2);');
    });

    it('translates indented statements whose first source-map segment starts after column 0', () => {
      // VLQ "EAEA" = (genCol +2, srcIdx 0, srcLine +2, srcCol 0); generated line 1 has only a col-2 mapping.
      const indentedMap = JSON.stringify({
        version: 3,
        sources: ['original.ts'],
        mappings: 'EAEA;EACA',
      });
      const js = `  const a = 1;\n  const b = 2;\n`;
      const result = instrumentForDebugger(js, { inputMap: indentedMap });
      expect(result.instrumentedLines).toEqual([3, 4]);
    });

    it('translates nonPromotedLines through inputMap', () => {
      const js = [
        'function isExpired(u) {',
        '  return u.expired;',
        '}',
        '[].filter(isExpired);',
      ].join('\n');
      const result = instrumentForDebugger(js, { inputMap: SHIFT_MAP_BY_ONE });
      expect(result.nonPromotedLines).toContain(3);
    });
  });

  describe('safe async promotion and nonPromotedLines', () => {
    it('does not promote functions passed as callbacks, constructors, exports, reassigned, tagged templates, optional calls, eval-scoped, or block-level FunctionDeclarations', () => {
      const cases = [
        ['function isExpired(u) {\n  return u.expired;\n}\n[].filter(isExpired);\n', 'isExpired'],
        ['function Point(x) {\n  this.x = x;\n}\nnew Point(1);\n', 'Point'],
        ['export function pub(x) {\n  return x;\n}\npub(1);\n', 'pub'],
        ['function exp(x) {\n  return x;\n}\nexport { exp };\nexp(1);\n', 'exp'],
        ['let fn = function (x) {\n  return x;\n};\nfn = (x) => x;\nfn(1);\n', 'function (x)'],
        ['function tag(s) {\n  return s[0];\n}\ntag`hi`;\n', 'tag'],
        ['function opt(x) {\n  return x;\n}\nopt?.(1);\n', 'opt'],
        ['function secret(x) {\n  return x;\n}\neval("secret");\nsecret(1);\n', 'secret'],
        ['if (true) {\n  function blockFn(x) {\n    return x;\n  }\n}\nblockFn(1);\n', 'blockFn'],
      ] as const;
      for (const [source] of cases) {
        const result = instrumentForDebugger(source);
        expect(result.code).not.toContain('async function');
        expect(result.code).not.toContain('async (');
      }
    });

    it('promotes direct, recursive, and mutually recursive local sync functions and boxes their returns', () => {
      const source = [
        'function isEven(n) {',
        '  if (n === 0) return true',
        '  else return isOdd(n - 1)',
        '}',
        'function isOdd(n) {',
        '  if (n === 0) return false',
        '  return (n, isEven(n - 1))',
        '}',
        'const res = isEven(4);',
      ].join('\n');
      const result = instrumentForDebugger(source);
      expect(result.code).toContain('async function isEven');
      expect(result.code).toContain('async function isOdd');
      expect(result.code).toContain('__lingua_dbg_box(true)');
      expect(result.code).toContain('__lingua_dbg_box((n, __lingua_dbg_unbox(__lingua_dbg_at(await isEven(n - 1), __lingua_dbg_f))))');
      expect(result.code).toContain('__lingua_dbg_unbox(__lingua_dbg_at(await isEven(4), 1))');
      expect(result.nonPromotedLines).toEqual([]);
    });

    it('reports nonPromotedLines for sync callbacks, StaticBlock, and unbraced else statements while excluding nested async lines', () => {
      const source = [
        'function isExpired(u) {',
        '  if (u.a) return true;',
        '  else return false;',
        '}',
        '[].filter(isExpired);',
        'class C {',
        '  static {',
        '    const s = 1;',
        '  }',
        '}',
        'function outer() {',
        '  const nested = async () => {',
        '    return 1;',
        '  };',
        '  return nested;',
        '}',
        '[].map(outer);',
      ].join('\n');
      const result = instrumentForDebugger(source);
      expect(result.nonPromotedLines).toEqual(expect.arrayContaining([2, 3, 8, 12, 15]));
      expect(result.nonPromotedLines).not.toContain(13);
      expect(result.instrumentedLines).toContain(13);
    });

    it('reports nonPromotedLines for multi-line expression-body synchronous arrows', () => {
      const singleExpr = 'const isExpired = (u) =>\n  u.expired;\nusers.filter(isExpired);\n';
      expect(instrumentForDebugger(singleExpr).nonPromotedLines).toEqual([2]);

      const multiExpr = 'const isExpired = (u) =>\n  u.active &&\n  u.expired;\nusers.filter(isExpired);\n';
      expect(instrumentForDebugger(multiExpr).nonPromotedLines).toEqual([2, 3]);

      const withNestedSyncObj = [
        'const make = (x) => ({ a: () => { return 1; },',
        '  b: x + 2,',
        '});',
      ].join('\n');
      expect(instrumentForDebugger(withNestedSyncObj).nonPromotedLines).toContain(2);

      const withNestedSyncArr = [
        'const make = (x) =>',
        '  [',
        '    () => { return x; },',
        '    x + 1,',
        '  ];',
      ].join('\n');
      expect(instrumentForDebugger(withNestedSyncArr).nonPromotedLines).toEqual(expect.arrayContaining([2, 3, 4]));

      const withNestedAsyncObj = [
        'const make = (x) => ({',
        '  a: async () => {',
        '    const y = 1;',
        '    // comment inside async fn',
        '    return y;',
        '  },',
        '  b: x + 2,',
        '});',
      ].join('\n');
      const asyncResult = instrumentForDebugger(withNestedAsyncObj);
      expect(asyncResult.nonPromotedLines).toContain(7);
      expect(asyncResult.nonPromotedLines).not.toContain(3);
      expect(asyncResult.nonPromotedLines).not.toContain(4);
      expect(asyncResult.nonPromotedLines).not.toContain(5);
      expect(asyncResult.instrumentedLines).toEqual(expect.arrayContaining([3, 5]));
    });

    it('does not fuse keywords with helper identifiers on spacing-free return or parenthesized direct calls', () => {
      const source = 'function f() { return{ a: 1 }; }\nconst t = typeof(f)();\n';
      const result = instrumentForDebugger(source);
      expect(result.code).toContain('return __lingua_dbg_box({ a: 1 })');
      expect(result.code).toContain('typeof __lingua_dbg_unbox(');
    });

    it('demotes Annex B.3.5 catch var, sloppy arguments escapes, and ASTs exceeding MAX_NESTING', () => {
      const catchVar = instrumentForDebugger('try { throw 1; } catch (f) { var f = () => { return 42; }; f(); }');
      expect(catchVar.code).not.toContain('async (');

      const argsCallee = instrumentForDebugger('function f(n) { if (n <= 1) return 1; return n * arguments.callee(n - 1); }\nf(3);');
      expect(argsCallee.code).not.toContain('async function f');

      const argsValueOf = instrumentForDebugger('function f(n) { if (n <= 1) return 1; return n * arguments.valueOf().callee(n - 1); }\nf(3);');
      expect(argsValueOf.code).not.toContain('async function f');

      const argsFloat = instrumentForDebugger('function f() { return arguments[1.5]; }\nf();');
      expect(argsFloat.code).not.toContain('async function f');

      const argsIndexedCall = instrumentForDebugger('function f() { return arguments[0](); }\nf(() => 1);');
      expect(argsIndexedCall.code).not.toContain('async function f');

      const argsOptionalCall = instrumentForDebugger('function f() { return arguments?.[0]?.(); }\nf(() => 1);');
      expect(argsOptionalCall.code).not.toContain('async function f');

      const argsTaggedTemplate = instrumentForDebugger('function f() { return arguments[0]`hi`; }\nf((s) => s[0]);');
      expect(argsTaggedTemplate.code).not.toContain('async function f');

      const argsLengthCall = instrumentForDebugger('function f() { arguments.length = () => 1; return arguments.length(); }\nf();');
      expect(argsLengthCall.code).not.toContain('async function f');

      const argsRead = instrumentForDebugger('function f() { return arguments.length + arguments[0]; }\nf(2);');
      expect(argsRead.code).not.toContain('async function f');

      const argsArrowInherit = instrumentForDebugger('function f() { const g = () => arguments[0](); return g(); }\nf(() => 1);');
      expect(argsArrowInherit.code).not.toContain('async function f');

      const nonArgumentsProp = instrumentForDebugger('function f(obj) { return obj.arguments + ({ arguments: 1 }).arguments; }\nf({ arguments: 2 });');
      expect(nonArgumentsProp.code).toContain('async function f');

      const deepAst = instrumentForDebugger(`function f(x) { return x > 1; }\nconst v = [1, 2, 3].filter(f).length${' + 0'.repeat(410)};`);
      expect(deepAst.code).not.toContain('async function f');
    });

    it('tracks nonPromotedLines and reach markers cleanly across curried and function-returning expression-body arrows', () => {
      const syncToSyncExpr = instrumentForDebugger([
        'const add = (x) =>',
        '  (y) =>',
        '    (z) =>',
        '      x + y + z;',
      ].join('\n'));
      expect(syncToSyncExpr.instrumentedLines).toEqual([1]);
      expect(syncToSyncExpr.nonPromotedLines).toEqual([2, 3, 4]);

      const syncToAsyncBlock = instrumentForDebugger([
        'const make = (x) =>',
        '  async (y) => {',
        '    const z =',
        '      x + y;',
        '    return z;',
        '  };',
      ].join('\n'));
      expect(syncToAsyncBlock.instrumentedLines).toEqual([1, 3, 5]);
      expect(syncToAsyncBlock.nonPromotedLines).toEqual([2]);
      expect(syncToAsyncBlock.code).not.toContain('__lingua_dbg_reach(');

      const syncToAsyncFn = instrumentForDebugger([
        'const make = (x) =>',
        '  async function (y) {',
        '    const z =',
        '      x + y;',
        '    return z;',
        '  };',
      ].join('\n'));
      expect(syncToAsyncFn.instrumentedLines).toEqual([1, 3, 5]);
      expect(syncToAsyncFn.nonPromotedLines).toEqual([2]);
      expect(syncToAsyncFn.code).not.toContain('__lingua_dbg_reach(');

      const asyncToSyncExpr = instrumentForDebugger([
        'const make = async (x) =>',
        '  (y) =>',
        '    x + y;',
      ].join('\n'));
      expect(asyncToSyncExpr.instrumentedLines).toEqual([1]);
      expect(asyncToSyncExpr.nonPromotedLines).toEqual([3]);

      const asyncToSyncBlock = instrumentForDebugger([
        'const make = async (x) =>',
        '  (y) => {',
        '    const z = x + y;',
        '    return z;',
        '  };',
      ].join('\n'));
      expect(asyncToSyncBlock.instrumentedLines).toEqual([1]);
      expect(asyncToSyncBlock.nonPromotedLines).toEqual([3, 4]);
      expect(asyncToSyncBlock.code).toContain('__lingua_dbg_reach(3, 3, 0);');
      expect(asyncToSyncBlock.code).toContain('__lingua_dbg_reach(4, 4, 0);');

      const syncToSyncBlock = instrumentForDebugger([
        'const make = (x) =>',
        '  (y) => {',
        '    const z = x + y;',
        '    return z;',
        '  };',
      ].join('\n'));
      expect(syncToSyncBlock.instrumentedLines).toEqual([1]);
      expect(syncToSyncBlock.nonPromotedLines).toEqual([2, 3, 4]);
      expect(syncToSyncBlock.code).toContain('__lingua_dbg_reach(3, 3, 0);');
      expect(syncToSyncBlock.code).toContain('__lingua_dbg_reach(4, 4, 0);');
    });
  });
});
