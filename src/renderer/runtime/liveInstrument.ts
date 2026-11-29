import { Parser } from 'acorn';
import MagicString from 'magic-string';
import type { LiveLoopSpan } from '../../shared/liveRun';
import { buildLineTranslator, type LineTranslator } from './debuggerInstrument';
import { HOISTED, MAX_NESTING, isFunction, isInjected, someChild, statementList, type AcornNode } from './instrumentAst';
import { LOOPS, chunkable, countedLoop, constNames, forHeader, retarget, scanLoop, takesTime, type CountedLoop } from './liveChunks';

/**
 * Live run signal; docs/ARCHITECTURE.md § Live run signal has the shapes. Hot
 * loops count in locals and write plain stores, and only call the tracker at a
 * threshold it sets from elapsed time, so V8 keeps optimizing the loop.
 */
export interface LiveInstrumentResult {
  code: string;
  map: string;
  /** Header and body end line of each loop, by id. */
  loops: LiveLoopSpan[];
}

const INTERNAL_CALL = /^__(mc_tick|lingua_)/;
const STATE = '__lingua_t';

/** Timing ticks and scope capture are injected too. */
function isInternal(stmt: AcornNode): boolean {
  if (isInjected(stmt)) return true;
  const callee = stmt.type === 'ExpressionStatement' && stmt.expression?.type === 'CallExpression' ? stmt.expression.callee : null;
  return callee?.type === 'Identifier' && INTERNAL_CALL.test(callee.name);
}


/** The statement's own work, without the statements it contains. */
function holdsRun(stmt: AcornNode): boolean {
  let inner = stmt;
  while (inner.type === 'LabeledStatement') inner = inner.body;
  if (LOOPS.has(inner.type) || inner.type === 'ThrowStatement') return true;
  switch (inner.type) {
    case 'ExpressionStatement':
      return takesTime(inner.expression);
    case 'VariableDeclaration':
      return inner.declarations.some((decl: AcornNode) => takesTime(decl.init) || takesTime(decl.id));
    case 'ReturnStatement':
      return takesTime(inner.argument);
    case 'IfStatement':
      return takesTime(inner.test);
    case 'SwitchStatement':
      return takesTime(inner.discriminant);
    default:
      return false;
  }
}

interface WalkState {
  readonly code: string;
  /** Names the program declares only with const, walked for on first use. */
  readonly declared: () => ReadonlySet<string>;
  readonly ms: MagicString;
  readonly translate: LineTranslator;
  readonly maxLine: number;
  readonly loops: LiveLoopSpan[];
}

function userLine(stmt: AcornNode, state: WalkState, edge: 'start' | 'end' = 'start'): number {
  const line = state.translate(stmt.loc?.[edge].line ?? 0);
  return Number.isInteger(line) && line > 0 && line <= state.maxLine ? line : 0;
}

/**
 * Inside a tracked loop the probe is a store the loop's next call reads; while
 * that loop's passes are slow it calls in, so a line that blocks still shows.
 */
function probe(stmt: AcornNode, state: WalkState, inLoop: boolean): string {
  if (HOISTED.has(stmt.type) || isInternal(stmt) || !holdsRun(stmt)) return '';
  const line = userLine(stmt, state);
  if (line === 0) return '';
  return inLoop ? `${STATE}.slow ? __lingua_live(${line}) : (${STATE}.line = ${line}); ` : `__lingua_live(${line}); `;
}

/** The one name a loop binds each pass (`for (const x of xs)`, `for (let i = 0; …)`), or null. */
function loopBinding(node: AcornNode): string | null {
  const head = node.type === 'ForStatement' ? node.init : node.type === 'ForOfStatement' || node.type === 'ForInStatement' ? node.left : null;
  if (head?.type === 'Identifier') return head.name;
  if (head?.type !== 'VariableDeclaration' || head.declarations.length !== 1) return null;
  const id = head.declarations[0].id;
  return id?.type === 'Identifier' ? id.name : null;
}

/** Text that runs a counted loop as chunks by narrowing its own bound, so a pass adds no work of its own. */
function countedChunk(loop: CountedLoop, id: number, init: string, update: string, lead: string): string {
  const { name, op, step, bound } = loop;
  const [a, n, c, m] = [`__lingua_a${id}`, `__lingua_n${id}`, `__lingua_c${id}`, `__lingua_m${id}`];
  const passes = step === 1 ? `${name} - ${a}` : `${a} - ${name}`;
  const limit = step === 1 ? `${a} + ${n}` : `${a} - ${n}`;
  // The chunk's last value, inclusive for <= and >=.
  const last = op === '<=' ? `${limit} - 1` : op === '>=' ? `${limit} + 1` : limit;
  const report = `${n} = __lingua_pass(${id}, ${passes}, ${name} ${step === 1 ? '-' : '+'} 1, ${JSON.stringify(name)})`;
  // When the loop's own test still holds at the chunk's end, the next chunk follows; otherwise the test ends the loop.
  const before = `typeof ${bound} === 'number' && ${limit} ${op} ${bound}`;
  // `>=`, so a counter a getter or valueOf moves past the chunk's end still reports instead of spinning.
  return `__lingua_L${id}: for (${init}, ${a} = ${name}; ; ) { if (${passes} >= ${n}) ${report}; const ${c} = ${before}, ${m} = ${c} ? ${last} : ${bound}; __lingua_I${id}: for (; ${name} ${op} ${m}; ${update}) { ${lead}`;
}

function wrapLoop(node: AcornNode, target: AcornNode, state: WalkState): boolean {
  const line = userLine(node, state);
  if (line === 0) return false;
  const id = state.loops.length;
  state.loops.push({ line, end: Math.max(line, userLine(node.body, state, 'end')) });
  const { ms, code } = state;
  const [p, n, b] = [`__lingua_p${id}`, `__lingua_n${id}`, `__lingua_b${id}`];
  const name = loopBinding(node);
  // Iteration itself can run user code, and code that runs mid-pass reads the pass from the state.
  const iterates = node.type === 'ForOfStatement' || node.type === 'ForInStatement';
  const scan = iterates ? null : scanLoop(node);
  const live = !scan || scan.callsOut || scan.nestedLoop;
  const canChunk = scan !== null && chunkable(node, code, scan);
  const parts = !canChunk ? null : node.type === 'WhileStatement' ? { init: '', test: code.slice(node.test.start, node.test.end), update: '' } : forHeader(code, node);
  const counted = parts && scan && !live && node.type === 'ForStatement' ? countedLoop(node, code, state.declared, scan) : null;
  if (live) {
    // The state is saved before the open call resets it for this loop.
    const saved = `const __lingua_s${id} = ${STATE}.pass, __lingua_v${id} = ${STATE}.value, __lingua_d${id} = ${STATE}.depth`;
    ms.appendLeft(target.start, `{ ${saved}; let ${p} = 0, ${n} = __lingua_loop(${id}${name ? `, ${JSON.stringify(name)}` : ''}); try { `);
    // Closes are prepended, so a loop nested at the same end closes first.
    ms.prependLeft(
      target.end,
      ` } finally { ${STATE}.pass = __lingua_s${id}; ${STATE}.value = __lingua_v${id}; ${STATE}.depth = __lingua_d${id}; } }`
    );
  } else {
    // No other code runs mid-pass, so the loop reports itself at its calls and is never opened or closed.
    const locals = counted ? '' : `${p} = 0, ${name ? `${b}, ` : ''}`;
    ms.appendLeft(target.start, `{ let ${locals}${n} = ${STATE}.strides[${id}]; `);
    ms.prependLeft(target.end, ' }');
  }
  if (node.type === 'ForOfStatement') {
    // Parenthesized, so a sequence such as (a, b) stays one argument.
    ms.appendLeft(node.right.start, `__lingua_of(${id}, (`);
    ms.prependLeft(node.right.end, '))');
  }
  const value = name ? (live ? ` ${STATE}.value = ${name};` : ` ${b} = ${name};`) : '';
  const pass = `${live ? `${STATE}.pass = ` : ''}++${p};${value}`;
  const call = `__lingua_pass(${id}, ${p}${name && !live ? `, ${b}, ${JSON.stringify(name)}` : ''})`;
  const body = node.body;
  const lead = body.type === 'BlockStatement' ? '' : probe(body, state, true);
  if (!parts) {
    ms.appendLeft(body.start, `{ ${pass} if (${p} === ${n}) ${n} = ${call}; ${lead}`);
    ms.prependLeft(body.end, ' }');
    return true;
  }
  const labels = new Set<string>();
  for (let up = node.__parent; up?.type === 'LabeledStatement'; up = up.__parent) labels.add(up.label.name);
  retarget(body, labels, id, ms);
  if (counted) {
    ms.overwrite(node.start, body.start, countedChunk(counted, id, parts.init, parts.update, lead), { contentOnly: true });
    ms.prependLeft(body.end, ` } if (!__lingua_c${id}) break; }`);
    return true;
  }
  const exit = parts.test ? `if (!(${parts.test})) break __lingua_L${id}; ` : '';
  ms.overwrite(
    node.start,
    body.start,
    // V8 stops optimizing the inner loop when the call comes after it, so it opens the next chunk.
    `__lingua_L${id}: for (${parts.init}; ; ) { if (${p} === ${n}) ${n} = ${call}; __lingua_I${id}: for (; ; ${parts.update}) { if (${p} === ${n}) break; ${exit}${pass} ${lead}`,
    { contentOnly: true }
  );
  ms.prependLeft(body.end, ' } }');
  return true;
}

function walk(node: AcornNode, parent: AcornNode | null, tracked: boolean, inLoop: boolean, state: WalkState, nesting: number): void {
  if (nesting > MAX_NESTING) return;
  const fn = isFunction(node);
  const innerTracked = fn ? !node.async && !node.generator : tracked;
  let innerLoop = fn ? false : inLoop;

  const list = statementList(node);
  if (list) {
    for (const stmt of list) {
      const text = probe(stmt, state, inLoop);
      if (text) state.ms.appendLeft(stmt.start, text);
    }
  }

  if (LOOPS.has(node.type) && tracked) {
    let target = node;
    let up = parent;
    while (up?.type === 'LabeledStatement' && up.body === target) {
      target = up;
      up = up.__parent;
    }
    if (wrapLoop(node, target, state)) innerLoop = true;
  }

  someChild(node, child => {
    child.__parent = node;
    walk(child, node, innerTracked, innerLoop, state, nesting + 1);
  });
}

/** Throws acorn's SyntaxError for malformed code, like the other instrumenters. */
export function instrumentForLive(
  code: string,
  options: { inputMap?: string; filename?: string; maxLine?: number } = {}
): LiveInstrumentResult {
  const filename = options.filename ?? 'user-code.js';
  const ast = Parser.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });
  const ms = new MagicString(code, { filename });
  const loops: LiveLoopSpan[] = [];
  let declared: ReadonlySet<string> | undefined;
  const state = { code, declared: () => (declared ??= constNames(ast)), ms, translate: buildLineTranslator(options.inputMap), maxLine: options.maxLine ?? Number.MAX_SAFE_INTEGER, loops };
  walk(ast, null, true, false, state, 0);
  return {
    code: ms.toString(),
    map: ms.generateMap({ source: filename, hires: 'boundary' }).toString(),
    loops,
  };
}

/** The runners' entry: null when the code does not parse, so the run still goes without the signal. */
export function tryInstrumentForLive(
  code: string,
  options: { inputMap?: string; filename?: string; maxLine?: number }
): LiveInstrumentResult | null {
  try {
    return instrumentForLive(code, options);
  } catch {
    return null;
  }
}
