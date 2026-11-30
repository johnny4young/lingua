import type MagicString from 'magic-string';
import { MAX_NESTING, forEachPatternName, isFunction, isInjected, isNode, someChild, type AcornNode } from './instrumentAst';

/** Loop shapes the live instrumenter runs as chunks; see liveInstrument.ts. */
export const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);

const TAKES_TIME = new Set(['CallExpression', 'NewExpression', 'AwaitExpression', 'YieldExpression', 'TaggedTemplateExpression', 'ImportExpression']);

/** A nested function or class body runs at another time than the code around it. */
const opaque = (node: AcornNode): boolean => isFunction(node) || node.type === 'ClassBody';

/** Whether running `node` itself can call out or wait. */
export function takesTime(node: AcornNode, nesting = 0): boolean {
  if (!isNode(node) || nesting > MAX_NESTING || opaque(node)) return false;
  return TAKES_TIME.has(node.type) || someChild(node, child => takesTime(child, nesting + 1));
}

/** What one walk of a loop finds; calls and nested loops inside nested functions do not count. */
export interface LoopScan {
  readonly callsOut: boolean;
  readonly nestedLoop: boolean;
  readonly closure: boolean;
  readonly headerClosure: boolean;
  readonly directEval: boolean;
  /** Names the body writes or declares, nested functions included. */
  readonly bodyWrites: ReadonlySet<string>;
}

function addWrites(node: AcornNode, add: (name: string) => void): void {
  if (node.type === 'AssignmentExpression') forEachPatternName(node.left, add);
  else if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') add(node.argument.name);
  else if (node.type === 'VariableDeclarator') forEachPatternName(node.id, add);
  else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type === 'Identifier') add(node.left.name);
  else if (node.type === 'CatchClause') forEachPatternName(node.param, add);
}

export function scanLoop(loop: AcornNode): LoopScan {
  const scan = { callsOut: false, nestedLoop: false, closure: false, headerClosure: false, directEval: false, bodyWrites: new Set<string>() };
  const add = (name: string) => scan.bodyWrites.add(name);
  const visit = (node: AcornNode, inFunction: boolean, inBody: boolean, nesting: number): void => {
    // Loop protection's guard only builds its Error to end the run.
    if (!isNode(node) || nesting > MAX_NESTING || (node.type === 'IfStatement' && isInjected(node))) return;
    const fn = isFunction(node) || node.type === 'ClassExpression' || node.type === 'ClassDeclaration';
    if (fn) {
      scan.closure = true;
      if (!inBody) scan.headerClosure = true;
    }
    const inside = inFunction || fn || opaque(node);
    if (!inside && TAKES_TIME.has(node.type)) scan.callsOut = true;
    if (!inside && node !== loop && LOOPS.has(node.type)) scan.nestedLoop = true;
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'eval') scan.directEval = true;
    if (inBody) addWrites(node, add);
    someChild(node, (child, key) => visit(child, inside, inBody || (node === loop && key === 'body'), nesting + 1));
  };
  visit(loop, false, false, 0);
  return scan;
}

/** The first `char` in `code[from, to)` outside block comments; a one-line header holds no line comment. */
function find(code: string, from: number, to: number, char: string): number {
  for (let index = from; index < to; index += 1) {
    if (code.startsWith('/*', index)) {
      const end = code.indexOf('*/', index + 2);
      if (end < 0 || end >= to) return -1;
      index = end + 1;
    } else if (code[index] === char) {
      return index;
    }
  }
  return -1;
}

/**
 * Init, test and update source of a one-line `for` header, cut at its own
 * separators so parentheses and comments around each part stay. Between the
 * parts there are only spaces, comments and parentheses.
 */
export function forHeader(code: string, node: AcornNode): { init: string; test: string; update: string } | null {
  const end = node.body.start;
  const open = find(code, node.start + 'for'.length, end, '(');
  const first = open < 0 ? -1 : find(code, node.init ? node.init.end : open + 1, end, ';');
  const second = first < 0 ? -1 : find(code, node.test ? node.test.end : first + 1, end, ';');
  const from = node.update?.end ?? second + 1;
  // The last `)` outside comments, so a comment before the body cannot pose as the header's end.
  let close = -1;
  for (let at = second < 0 ? -1 : find(code, from, end, ')'); at >= 0; at = find(code, at + 1, end, ')')) close = at;
  if (close < from) return null;
  return { init: code.slice(open + 1, first), test: code.slice(first + 1, second).trim(), update: code.slice(second + 1, close) };
}

/**
 * A `for` or `while` loop whose header fits on one line runs as chunks; the
 * header is rewritten, so it must hold no function, and a `for` that declares
 * with `let` or `const` must create no closure that could keep a pass's binding.
 */
export function chunkable(node: AcornNode, code: string, scan: LoopScan): boolean {
  if (node.type !== 'ForStatement' && node.type !== 'WhileStatement') return false;
  if (/[\n\r\u2028\u2029]/u.test(code.slice(node.start, node.body.start))) return false;
  const perPass = node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var';
  return !scan.headerClosure && !(perPass && scan.closure) && !scan.directEval;
}

/** Points `break` and `continue` that leave this loop at the chunk loops. */
export function retarget(node: AcornNode, labels: Set<string>, id: number, ms: MagicString, inLoop = false, inSwitch = false, nesting = 0): void {
  if (!isNode(node) || nesting > MAX_NESTING || opaque(node)) return;
  const loop = inLoop || LOOPS.has(node.type);
  // Only a labeled continue can leave this loop from inside a nested one.
  if (loop && labels.size === 0) return;
  const select = inSwitch || node.type === 'SwitchStatement';
  if (node.type === 'BreakStatement' && !node.label && !loop && !select) {
    ms.appendLeft(node.start + 'break'.length, ` __lingua_L${id}`);
  } else if (node.type === 'ContinueStatement' && node.label && labels.has(node.label.name)) {
    ms.overwrite(node.label.start, node.label.end, `__lingua_I${id}`);
  }
  someChild(node, child => retarget(child, labels, id, ms, loop, select, nesting + 1));
}

/** A `for` that counts by one from an integer literal to a number literal or a `const` bound. */
export interface CountedLoop {
  readonly name: string;
  readonly op: '<' | '<=' | '>' | '>=';
  readonly step: 1 | -1;
  readonly bound: string;
}

/** A number literal, negated any number of times, whose value `accept` takes. */
const isNumeric = (node: AcornNode, accept: (value: number) => boolean): boolean =>
  (node?.type === 'Literal' && typeof node.value === 'number' && accept(node.value)) ||
  (node?.type === 'UnaryExpression' && node.operator === '-' && isNumeric(node.argument, accept));

function stepOf(update: AcornNode, name: string): 1 | -1 | 0 {
  if (update?.type === 'UpdateExpression' && update.argument?.type === 'Identifier' && update.argument.name === name) {
    return update.operator === '++' ? 1 : -1;
  }
  const byOne = update?.type === 'AssignmentExpression' && update.left?.type === 'Identifier' && update.left.name === name && update.right?.type === 'Literal' && update.right.value === 1;
  return byOne && update.operator === '+=' ? 1 : byOne && update.operator === '-=' ? -1 : 0;
}

function collectHoistedNonConst(node: AcornNode, out: Set<string>, nesting = 0): void {
  if (!isNode(node) || nesting > MAX_NESTING) return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations ?? []) forEachPatternName(decl.id, name => out.add(name));
  } else if (node.type === 'FunctionDeclaration' && node.id?.name) {
    out.add(node.id.name);
  }
  if (isFunction(node)) return;
  someChild(node, child => collectHoistedNonConst(child, out, nesting + 1));
}

function collectScopeBindings(scope: AcornNode): { consts: Set<string>; nonConsts: Set<string> } {
  const consts = new Set<string>();
  const nonConsts = new Set<string>();
  if (scope.type === 'Program' || scope.type === 'BlockStatement' || scope.type === 'SwitchStatement') {
    const stmts: AcornNode[] =
      scope.type === 'SwitchStatement'
        ? (scope.cases ?? []).flatMap((c: AcornNode) => c.consequent ?? [])
        : (scope.body ?? []);
    for (const stmt of stmts) {
      if (stmt.type === 'VariableDeclaration') {
        const into = stmt.kind === 'const' ? consts : nonConsts;
        for (const decl of stmt.declarations ?? []) forEachPatternName(decl.id, name => into.add(name));
      } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        nonConsts.add(stmt.id.name);
      } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
        nonConsts.add(stmt.id.name);
      } else if (stmt.type === 'ImportDeclaration') {
        for (const spec of stmt.specifiers ?? []) {
          if (spec.local?.name) nonConsts.add(spec.local.name);
        }
      }
    }
    if (scope.type === 'Program') {
      for (const stmt of stmts) collectHoistedNonConst(stmt, nonConsts);
    }
  } else if (scope.type === 'ForStatement') {
    if (scope.init?.type === 'VariableDeclaration') {
      const into = scope.init.kind === 'const' ? consts : nonConsts;
      for (const decl of scope.init.declarations ?? []) forEachPatternName(decl.id, name => into.add(name));
    }
  } else if (scope.type === 'ForInStatement' || scope.type === 'ForOfStatement') {
    if (scope.left?.type === 'VariableDeclaration') {
      const into = scope.left.kind === 'const' ? consts : nonConsts;
      for (const decl of scope.left.declarations ?? []) forEachPatternName(decl.id, name => into.add(name));
    }
  } else if (scope.type === 'CatchClause') {
    if (scope.param) forEachPatternName(scope.param, name => nonConsts.add(name));
  } else if (isFunction(scope)) {
    if (scope.id?.name) nonConsts.add(scope.id.name);
    for (const param of scope.params ?? []) forEachPatternName(param, name => nonConsts.add(name));
    if (scope.body) collectHoistedNonConst(scope.body, nonConsts);
  }
  return { consts, nonConsts };
}

/**
 * Names whose innermost visible binding at `node` is a lexical `const`,
 * so a loop bound using one cannot change mid-loop or resolve to a global getter.
 */
export function constNamesAt(node: AcornNode): ReadonlySet<string> {
  const resolved = new Set<string>();
  const shadowed = new Set<string>();
  for (let current = node.__parent; current; current = current.__parent) {
    if (
      current.type === 'Program' ||
      current.type === 'BlockStatement' ||
      current.type === 'SwitchStatement' ||
      current.type === 'ForStatement' ||
      current.type === 'ForInStatement' ||
      current.type === 'ForOfStatement' ||
      current.type === 'CatchClause' ||
      isFunction(current)
    ) {
      const { consts, nonConsts } = collectScopeBindings(current);
      for (const name of nonConsts) shadowed.add(name);
      for (const name of consts) {
        if (!shadowed.has(name)) {
          resolved.add(name);
          shadowed.add(name);
        }
      }
    }
  }
  return resolved;
}

export function countedLoop(node: AcornNode, code: string, declared: () => ReadonlySet<string>, scan: LoopScan): CountedLoop | null {
  const decl = node.init?.type === 'VariableDeclaration' && node.init.declarations.length === 1 ? node.init.declarations[0] : null;
  if (decl?.id?.type !== 'Identifier' || !isNumeric(decl.init, Number.isSafeInteger)) return null;
  const name: string = decl.id.name;
  const test = node.test;
  if (test?.type !== 'BinaryExpression' || test.left?.type !== 'Identifier' || test.left.name !== name) return null;
  const step = stepOf(node.update, name);
  const op = test.operator;
  if (!(step === 1 && (op === '<' || op === '<=')) && !(step === -1 && (op === '>' || op === '>='))) return null;
  const bound = test.right;
  const variable = bound?.type === 'Identifier' && bound.name !== name && declared().has(bound.name);
  if (!variable && !isNumeric(bound, () => true)) return null;
  if (scan.closure || scan.bodyWrites.has(name) || (variable && scan.bodyWrites.has(bound.name))) return null;
  return { name, op, step, bound: variable ? bound.name : `(${code.slice(bound.start, bound.end)})` };
}
