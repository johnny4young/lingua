// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});

import { instrumentForDebugger } from '@/runtime/debuggerInstrument';
import type { WorkerResponse } from '@/types/execution';

type Paused = Extract<WorkerResponse, { type: 'paused' }>;

interface RunOutcome {
  stdout: string[];
  result: unknown;
  error: string | null;
}

async function runInWorker(source: string, debug: boolean): Promise<RunOutcome> {
  vi.resetModules();
  const stdout: string[] = [];
  let result: unknown = undefined;
  let error: string | null = null;
  const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
  vi.stubGlobal('postMessage', (message: WorkerResponse) => {
    if (message.type === 'console') {
      stdout.push(message.args.join(' '));
    } else if (message.type === 'result') {
      result = message.value;
    } else if (message.type === 'error') {
      error = message.error.message;
    }
  });
  const handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
  const code = debug ? instrumentForDebugger(source).code : source;
  await handler({
    data: {
      type: 'execute',
      runId: debug ? 'dbg' : 'run',
      code,
      debug,
      breakpoints: debug ? [{ line: 999999 }] : [],
    },
  } as MessageEvent);
  return { stdout, result, error };
}

async function expectEquivalent(source: string, expectedStdout?: string[]): Promise<void> {
  const runOutcome = await runInWorker(source, false);
  const debugOutcome = await runInWorker(source, true);
  expect(debugOutcome).toEqual(runOutcome);
  if (expectedStdout !== undefined) {
    expect(debugOutcome.stdout).toEqual(expectedStdout);
  }
}

async function debugRunWithBreakpoints(
  source: string,
  breakpoints: number[],
  maxPauses = 10
): Promise<{ pauses: Paused[]; stdout: string[]; error: string | null }> {
  vi.resetModules();
  const pauses: Paused[] = [];
  const stdout: string[] = [];
  let error: string | null = null;
  const { createJsWorkerMessageHandler } = await import('@/workers/js-worker-execution');
  let handler: (event: MessageEvent) => Promise<void> = async () => {};
  vi.stubGlobal('postMessage', (message: WorkerResponse) => {
    if (message.type === 'console') {
      stdout.push(message.args.join(' '));
    } else if (message.type === 'error') {
      error = message.error.message;
    } else if (message.type === 'paused') {
      pauses.push(message);
      const next = pauses.length >= maxPauses
        ? { type: 'detach', runId: 'dbg' }
        : { type: 'resume', runId: 'dbg' };
      setTimeout(() => void handler({ data: next } as MessageEvent));
    }
  });
  handler = createJsWorkerMessageHandler(globalThis as unknown as Worker);
  const { code } = instrumentForDebugger(source);
  await handler({
    data: {
      type: 'execute',
      runId: 'dbg',
      code,
      debug: true,
      breakpoints: breakpoints.map((line) => ({ line })),
    },
  } as MessageEvent);
  return { pauses, stdout, error };
}

afterEach(() => vi.unstubAllGlobals());

describe('JS worker Run/Debug equivalence', () => {
  it('preserves filter, some, sort, reduce, and constructor results', async () => {
    await expectEquivalent(
      [
        'function isExpired(u) {',
        '  return u.expired;',
        '}',
        'const users = [',
        "  { name: 'ana', expired: false },",
        "  { name: 'luis', expired: true },",
        '];',
        'console.log(users.filter((u) => isExpired(u)).map((u) => u.name).join(","));',
        'console.log(users.some(isExpired));',
      ].join('\n'),
      ['luis', 'true']
    );

    await expectEquivalent(
      [
        'function cmp(a, b) {',
        '  return a - b;',
        '}',
        'function sum(acc, n) {',
        '  return acc + n;',
        '}',
        'function Point(x) {',
        '  this.x = x;',
        '}',
        'console.log([3, 1, 2].sort(cmp).join(","));',
        'console.log([1, 2, 3].reduce(sum, 0));',
        'console.log(new Point(7).x);',
      ].join('\n'),
      ['1,2,3', '6', '7']
    );
  });

  it('demotes transitive synchronous call chains called from callbacks', async () => {
    await expectEquivalent(
      [
        'function leaf(n) {',
        '  return n > 1;',
        '}',
        'function mid(n) {',
        '  return leaf(n);',
        '}',
        'function pred(n) {',
        '  return mid(n);',
        '}',
        'console.log([1, 2, 3].filter(pred).join(","));',
        'console.log([1, 2, 3].filter((n) => mid(n)).join(","));',
      ].join('\n'),
      ['2,3', '2,3']
    );
  });

  it('keeps mutual recursion demoted when one member escapes as a callback', async () => {
    await expectEquivalent(
      [
        'function isEven(n) {',
        '  if (n === 0) return true;',
        '  return isOdd(n - 1);',
        '}',
        'function isOdd(n) {',
        '  if (n === 0) return false;',
        '  return isEven(n - 1);',
        '}',
        'console.log([0, 1, 2, 3, 4].filter(isEven).join(","));',
      ].join('\n'),
      ['0,2,4']
    );
  });

  it('handles semicolon-less unbraced branches and sequence expressions in promoted functions', async () => {
    await expectEquivalent(
      [
        'function fact(n) {',
        '  if (n <= 1) return 1',
        '  else return n * fact(n - 1)',
        '}',
        'let total = 0',
        'function add(n) {',
        '  total += n',
        '}',
        'if (true) add(2)',
        'for (let i = 0; i < 2; i++) add(i)',
        'if (true) if (true) add(10)',
        'function seq(x) {',
        '  const log = [];',
        '  return (log.push(x), x * 2)',
        '}',
        'function seqNoParens(x) {',
        '  let a = x + 1;',
        '  return a, a + 10;',
        '}',
        'console.log(fact(5), total, seq(4), seqNoParens(2));',
      ].join('\n'),
      ['120 13 8 13']
    );
  });

  it('preserves Promise identity, concurrency, chaining, timers, and rejections for sync functions returning Promises', async () => {
    await expectEquivalent(
      [
        'function delay(ms, value) {',
        '  return new Promise((resolve) => setTimeout(() => resolve(value), ms));',
        '}',
        'function fail(msg) {',
        '  return Promise.reject(new Error(msg));',
        '}',
        'const raced = await Promise.race([delay(40, "slow"), delay(5, "fast")]);',
        'const stored = delay(5, "stored");',
        'const chained = await stored.then((v) => v + "!");',
        'const awaited = await delay(5, "direct");',
        'const order = [];',
        'function later() {',
        '  return new Promise((resolve) => setTimeout(() => { order.push("b"); resolve("done"); }, 10));',
        '}',
        'const pLater = later();',
        'order.push("a");',
        'await pLater;',
        'const rejected = fail("boom");',
        'const caught = await rejected.catch((e) => e.message);',
        'console.log(raced, chained, awaited, order.join(","), caught);',
      ].join('\n'),
      ['fast stored! direct a,b boom']
    );
  });

  it('does not inject await on un-awaited calls to already-async functions', async () => {
    await expectEquivalent(
      [
        'const events = [];',
        'async function job(name, ms) {',
        '  await new Promise((resolve) => setTimeout(resolve, ms));',
        '  events.push(name);',
        '  return name;',
        '}',
        'const p = job("one", 5);',
        'const fromThen = await p.then((v) => v.toUpperCase());',
        'const pair = await Promise.all([job("slow", 35), job("fast", 5)]);',
        'console.log(fromThen, pair.join(","), events.join(","));',
      ].join('\n'),
      ['ONE slow,fast one,fast,slow']
    );
  });

  it('respects lexical shadowing, parameters, switch blocks, and param-default vs body var', async () => {
    await expectEquivalent(
      [
        'function f(x) {',
        '  return x + 1;',
        '}',
        'function outer() {',
        '  const f = (x) => {',
        '    return x * 2;',
        '  };',
        '  return [1, 2].map(f).join(",");',
        '}',
        'function withParam(f) {',
        '  return [3, 4].map(f).join(",");',
        '}',
        'function inSwitch(v) {',
        '  switch (v) {',
        '    case 1: {',
        '      const f = (x) => x * 3;',
        '      return [2].map(f)[0];',
        '    }',
        '    default:',
        '      return f(v);',
        '  }',
        '}',
        'function base() {',
        '  return 1;',
        '}',
        'function defaultWithBodyVar(x = base()) {',
        '  var base = 2;',
        '  return x + base;',
        '}',
        'console.log(f(0), outer(), withParam((n) => n + 10), inSwitch(1), inSwitch(5), defaultWithBodyVar());',
      ].join('\n'),
      ['1 2,4 13,14 6 6 3']
    );
  });

  it('handles destructuring defaults and computed keys', async () => {
    await expectEquivalent(
      [
        'function keyName() {',
        '  return "a";',
        '}',
        'function fallback() {',
        '  return 42;',
        '}',
        'const { [keyName()]: x = fallback() } = {};',
        'let caughtVal = 0;',
        'try {',
        '  throw {};',
        '} catch ({ [keyName()]: e = fallback() }) {',
        '  caughtVal = e;',
        '}',
        'console.log(x, caughtVal);',
      ].join('\n'),
      ['42 42']
    );
  });

  it('preserves sloppy-mode Annex B block-level FunctionDeclaration semantics', async () => {
    await expectEquivalent(
      [
        'if (true) {',
        '  function blockFn(x) {',
        '    return x + 1;',
        '  }',
        '}',
        'console.log(blockFn(1), [1, 2].map(blockFn).join(","));',
      ].join('\n'),
      ['2 2,3']
    );

    await expectEquivalent(
      [
        'function outerFn() {',
        '  return 1;',
        '}',
        'if (true) {',
        '  function outerFn() {',
        '    return 2;',
        '  }',
        '}',
        'console.log(outerFn());',
      ].join('\n'),
      ['2']
    );

    await expectEquivalent(
      [
        'function shared(x) {',
        '  return x + 1;',
        '}',
        'function inner() {',
        '  if (true) {',
        '    function shared(x) {',
        '      return x * 10;',
        '    }',
        '  }',
        '  return [2].map(shared)[0];',
        '}',
        'console.log(shared(1), inner());',
      ].join('\n'),
      ['2 20']
    );
  });

  it('handles named FunctionExpression self-calls and escapes', async () => {
    await expectEquivalent(
      [
        'const factExpr = function self(n) {',
        '  if (n <= 1) return 1;',
        '  return n * self(n - 1);',
        '};',
        'const escapedExpr = function self2(n) {',
        '  if (Array.isArray(n)) return n.map(self2);',
        '  return n + 1;',
        '};',
        'console.log(factExpr(4), escapedExpr([1, 2]).join(","));',
      ].join('\n'),
      ['24 2,3']
    );
  });

  it('demotes reassigned, redeclared, tagged-template, optional-call, method-accessed, indirect, and shorthand functions', async () => {
    await expectEquivalent(
      [
        'let mut = function (x) { return x + 1; };',
        'mut = function (x) { return x + 2; };',
        'var dup = function () { return 1; };',
        'var dup = function () { return 2; };',
        'function tag(strings, v) { return strings[0] + v; }',
        'function opt(x) { return x * 2; }',
        'function bound(x) { return x + 3; }',
        'function indirect(x) { return x + 4; }',
        'function sh(x) { return x + 5; }',
        'const holder = { sh };',
        'console.log(mut(1), dup(), tag`v=${3}`, opt?.(4), bound.call(null, 5), bound.length, (0, indirect)(6), holder.sh(7));',
      ].join('\n'),
      ['3 2 v=3 8 8 1 10 12']
    );
  });

  it('demotes functions called from non-awaitable sites and supports postfix/exponentiation in async arrows', async () => {
    await expectEquivalent(
      [
        'function helper() {',
        '  return { x: 3 };',
        '}',
        'function paramHelper() {',
        '  return 5;',
        '}',
        'function fieldHelper() {',
        '  return 6;',
        '}',
        'function staticHelper() {',
        '  return 7;',
        '}',
        'function genHelper() {',
        '  return 8;',
        '}',
        'function methodHelper() {',
        '  return 9;',
        '}',
        'function withDefault(v = paramHelper()) {',
        '  return v;',
        '}',
        'class Box {',
        '  val = fieldHelper();',
        '  static s = 0;',
        '  static { Box.s = staticHelper(); }',
        '  getVal() { return methodHelper(); }',
        '}',
        'function* gen() {',
        '  yield genHelper();',
        '}',
        'const run = async () => helper().x;',
        'function num() {',
        '  return 3;',
        '}',
        'const sq = async () => num() ** 2;',
        'console.log(withDefault(), new Box().val, Box.s, new Box().getVal(), [...gen()][0], await run(), await sq());',
      ].join('\n'),
      ['5 6 7 9 8 3 9']
    );
  });

  it('demotes enclosing candidates when direct eval is present', async () => {
    await expectEquivalent(
      [
        'function secret(x) {',
        '  return x * 2;',
        '}',
        'const fn = eval("secret");',
        'console.log([2, 3].map(fn).join(","));',
      ].join('\n'),
      ['4,6']
    );
  });

  it('still pauses inside directly called local sync functions including direct and mutual recursion', async () => {
    const directSource = [
      'function add(a, b) {',
      '  const sum = a + b;',
      '  return sum;',
      '}',
      'console.log(add(2, 3));',
    ].join('\n');
    const direct = await debugRunWithBreakpoints(directSource, [2], 5);
    expect(direct.error).toBeNull();
    expect(direct.stdout).toEqual(['5']);
    expect(direct.pauses).toHaveLength(1);
    expect(direct.pauses[0]?.line).toBe(2);
    expect(direct.pauses[0]?.callStack[0]?.functionName).toBe('add');

    const mutualSource = [
      'function isEven(n) {',
      '  if (n === 0) return true;',
      '  return isOdd(n - 1);',
      '}',
      'function isOdd(n) {',
      '  if (n === 0) return false;',
      '  return isEven(n - 1);',
      '}',
      'console.log(isEven(2));',
    ].join('\n');
    const mutual = await debugRunWithBreakpoints(mutualSource, [6], 5);
    expect(mutual.error).toBeNull();
    expect(mutual.stdout).toEqual(['true']);
    expect(mutual.pauses).toHaveLength(1);
    expect(mutual.pauses[0]?.line).toBe(6);
    expect(mutual.pauses[0]?.callStack.map((f) => f.functionName)).toEqual(['isOdd', 'isEven', '<module>']);
  });

  it('preserves whitespace boundaries on spacing-free return and parenthesized direct calls', async () => {
    await expectEquivalent(
      [
        'function retObj() { return{ a: 1 }; }',
        'function retArr() { return[1, 2]; }',
        'function retStr() { return"hi"; }',
        'function retTpl() { return`ok`; }',
        'function retNot(x) { return!x; }',
        'function num() { return 42; }',
        'function retParenCall() { return(num)(); }',
        'async function awaitParenCall() { return await(num)(); }',
        'const holder = { x: 1 };',
        'function getHolder() { return holder; }',
        'let thrown = 0;',
        'try { throw(num)(); } catch (e) { thrown = e; }',
        'console.log(retObj().a, retArr().length, retStr(), retTpl(), retNot(0), typeof(num)(), void(num)(), retParenCall(), await awaitParenCall(), delete(getHolder)().x, holder.x, thrown);',
      ].join('\n'),
      ['1 2 hi ok true number undefined 42 42 true undefined 42']
    );
  });

  it('keeps boxed returns immune to Object.prototype.then pollution and leaks no internal symbols', async () => {
    await expectEquivalent(
      [
        'function f() { return 42; }',
        'let leaked = "none";',
        'Object.defineProperty(Object.prototype, "then", {',
        '  configurable: true,',
        '  value(res) {',
        '    leaked = Object.getOwnPropertySymbols(this).map((s) => s.description).join(",") || "called";',
        '    res("polluted");',
        '  },',
        '});',
        'let result;',
        'try {',
        '  result = f();',
        '} finally {',
        '  delete Object.prototype.then;',
        '}',
        'console.log(result, leaked);',
      ].join('\n'),
      ['42 none']
    );

    await expectEquivalent(
      [
        'function f() { return 42; }',
        'Object.defineProperty(Object.prototype, "then", {',
        '  configurable: true,',
        '  get() { throw new Error("then-getter"); },',
        '});',
        'let result;',
        'try {',
        '  result = f();',
        '} finally {',
        '  delete Object.prototype.then;',
        '}',
        'console.log(result);',
      ].join('\n'),
      ['42']
    );
  });

  it('does not promote Annex B.3.5 catch-parameter var declarations', async () => {
    await expectEquivalent(
      [
        'try {',
        '  throw 1;',
        '} catch (f) {',
        '  var f = () => { return 42; };',
        '  console.log(f());',
        '}',
        'try {',
        '  throw 1;',
        '} catch (g) {',
        '  {',
        '    var g = () => { return 43; };',
        '  }',
        '  console.log(g());',
        '}',
        'function outer() {',
        '  try {',
        '    throw 1;',
        '  } catch (h) {',
        '    var h = function () { return 44; };',
        '    return h();',
        '  }',
        '}',
        'console.log(outer());',
      ].join('\n'),
      ['42', '43', '44']
    );
  });

  it('demotes functions using sloppy-mode arguments.callee including arrow-inherited and escaping references', async () => {
    await expectEquivalent(
      [
        'function fact(n) {',
        '  if (n <= 1) return 1;',
        '  return n * arguments.callee(n - 1);',
        '}',
        'function mapSelf(n) {',
        '  if (Array.isArray(n)) return n.map(arguments.callee);',
        '  return n + 1;',
        '}',
        'function arrowCallee(n) {',
        '  const step = () => arguments.callee;',
        '  if (n <= 0) return 1;',
        '  return n * step()(n - 1);',
        '}',
        'function computedCallee(n) {',
        '  const k = "callee";',
        '  if (n <= 1) return 1;',
        '  return n * arguments[k](n - 1);',
        '}',
        'function escapedArgs(n) {',
        '  const a = arguments;',
        '  if (n <= 1) return 1;',
        '  return n * a.callee(n - 1);',
        '}',
        'console.log(fact(4), mapSelf([1, 2]).join(","), arrowCallee(4), computedCallee(4), escapedArgs(4));',
      ].join('\n'),
      ['24 2,3 24 24 24']
    );
  });

  it('fails closed when AST depth exceeds MAX_NESTING', async () => {
    const deepExpr = `[1, 2, 3].filter(f).length${' + 0'.repeat(410)}`;
    await expectEquivalent(
      [
        'function f(x) {',
        '  return x > 1;',
        '}',
        `const v = ${deepExpr};`,
        'console.log(v);',
      ].join('\n'),
      ['2']
    );
  });

  it('never diverges between promotion analysis and AST rewrites near MAX_NESTING across switch cases and object patterns', async () => {
    await expectEquivalent(
      [
        'function f() { return 42; }',
        `switch (1) { case 1: switch (1) { case 1: var x = f()${' + 0'.repeat(394)}; } }`,
        'console.log(x);',
      ].join('\n'),
      ['42']
    );

    await expectEquivalent(
      [
        `switch (1) { case 1: switch (1) { case 1: ${'{'.repeat(392)} var f = () => { return 42; }; ${'}'.repeat(392)} } }`,
        'console.log(f());',
      ].join('\n'),
      ['42']
    );

    const openObj = '{ a: '.repeat(198);
    const closeObj = ' }'.repeat(198);
    await expectEquivalent(
      [
        'function f() { return 42; }',
        `function read(${openObj}v = f()${closeObj}) { return v; }`,
        'let obj = {};',
        'let cur = obj;',
        'for (let i = 0; i < 197; i += 1) { cur.a = {}; cur = cur.a; }',
        'console.log(read(obj));',
      ].join('\n'),
      ['42']
    );
  });

  it('demotes functions escaping arguments via prototype methods or this-binding calls', async () => {
    await expectEquivalent(
      [
        'function fact(n) {',
        '  if (n <= 1) return 1;',
        '  return n * arguments.valueOf().callee(n - 1);',
        '}',
        'function optFact(n) {',
        '  if (n <= 1) return 1;',
        '  return n * arguments?.valueOf()?.callee(n - 1);',
        '}',
        'function probe() {',
        '  return this.callee.constructor.name;',
        '}',
        'function indexedCall() {',
        '  return arguments[0]();',
        '}',
        'function optionalIndexedCall() {',
        '  return arguments?.[0]?.();',
        '}',
        'function taggedCall() {',
        '  return arguments[0]`hi`;',
        '}',
        'function lengthCall() {',
        '  arguments.length = probe;',
        '  return arguments.length();',
        '}',
        'function arrowIndexedCall() {',
        '  const call = () => arguments[0]();',
        '  return call();',
        '}',
        'console.log(',
        '  fact(4),',
        '  optFact(4),',
        '  indexedCall(probe),',
        '  optionalIndexedCall(probe),',
        '  taggedCall(probe),',
        '  lengthCall(),',
        '  arrowIndexedCall(probe)',
        ');',
      ].join('\n'),
      ['24 24 Function Function Function Function Function']
    );
  });

  it('keeps boxed returns and frame tracking immune to WeakMap.prototype monkey-patching', async () => {
    await expectEquivalent(
      [
        'function f() { return 42; }',
        'const origGet = WeakMap.prototype.get;',
        'const origSet = WeakMap.prototype.set;',
        'const origDel = WeakMap.prototype.delete;',
        'let leaked = 0;',
        'WeakMap.prototype.set = function (k, v) {',
        '  leaked += 1;',
        '  return origSet.call(this, k, v);',
        '};',
        'WeakMap.prototype.get = function () {',
        '  leaked += 1;',
        '  return "polluted";',
        '};',
        'WeakMap.prototype.delete = function (k) {',
        '  leaked += 1;',
        '  return origDel.call(this, k);',
        '};',
        'let result;',
        'try {',
        '  result = f();',
        '} finally {',
        '  WeakMap.prototype.get = origGet;',
        '  WeakMap.prototype.set = origSet;',
        '  WeakMap.prototype.delete = origDel;',
        '}',
        'console.log(result, leaked);',
      ].join('\n'),
      ['42 0']
    );
  });
});
