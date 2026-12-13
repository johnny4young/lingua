/**
 * Loop protection transformation.
 *
 * Injects iteration counters into `for`, `while`, and `do-while` loops
 * to halt execution when the iteration count exceeds a configurable limit.
 * Prevents infinite loops from freezing the application.
 */

import { Parser } from 'acorn';
import MagicString from 'magic-string';
import { MAX_NESTING, isNode, someChild, type AcornNode } from '../runtime/instrumentAst';
import { finishSourceTransform, type RecordSourceMap } from './sourceTransform';
import { tripleQuoteAfter } from './pythonTripleQuote';

export const DEFAULT_MAX_ITERATIONS = 10_000;

const JS_LOOP_TYPES = new Set([
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
]);

const STATEMENT_LIST_PARENTS = new Set(['Program', 'BlockStatement', 'SwitchCase', 'StaticBlock']);

// ---------------------------------------------------------------------------
// JS / TS loop protection
// ---------------------------------------------------------------------------

/**
 * Inject loop protection into JavaScript code via Acorn AST.
 *
 * Initializes a unique counter before each loop (outside any labels, wrapping
 * single-statement control-flow parents when needed) and increments/checks it
 * at the start of the loop body (wrapping brace-less bodies in `{ ... }`).
 * All injections stay on the loop's original source line so inline answers and
 * stack locations preserve line alignment.
 */
export function injectJSLoopProtection(
  code: string,
  maxIterations: number = DEFAULT_MAX_ITERATIONS,
  recordMap?: RecordSourceMap
): string {
  let ast: AcornNode | undefined;
  // Module (strict) parsing first; sloppy code such as `with` or legacy octal
  // only parses as a script, and must still get its guards.
  for (const sourceType of ['module', 'script'] as const) {
    try {
      ast = Parser.parse(code, {
        ecmaVersion: 'latest',
        sourceType,
        locations: true,
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
      });
      break;
    } catch {
      // Try the next source type.
    }
  }
  if (!ast) return code;

  const loops: Array<{ node: AcornNode; parent: AcornNode | null }> = [];
  const collect = (node: AcornNode, parent: AcornNode | null, nesting: number): void => {
    if (!isNode(node) || nesting > MAX_NESTING) return;
    node.__parent = parent;
    if (JS_LOOP_TYPES.has(node.type)) {
      loops.push({ node, parent });
    }
    someChild(node, child => collect(child, node, nesting + 1));
  };
  collect(ast, null, 0);

  if (loops.length === 0) return code;

  const source = new MagicString(code);
  let loopId = 0;

  for (const { node } of loops) {
    let target = node;
    let parent = node.__parent as AcornNode | null;
    while (parent?.type === 'LabeledStatement' && parent.body === target) {
      target = parent;
      parent = parent.__parent as AcornNode | null;
    }
    const counter = `__lp${loopId++}`;
    const line = node.loc?.start.line ?? 1;
    const guard = ` if(++${counter}>${maxIterations}) throw new Error("Loop exceeded ${maxIterations} iterations (line ${line}). Possible infinite loop.");`;

    if (parent && !STATEMENT_LIST_PARENTS.has(parent.type)) {
      source.appendLeft(target.start, `{ var ${counter}=0; `);
      source.prependRight(target.end, ' }');
    } else {
      source.appendLeft(target.start, `var ${counter}=0; `);
    }

    const body = node.body as AcornNode;
    if (body.type === 'BlockStatement') {
      source.appendLeft(body.start + 1, guard);
    } else {
      source.appendLeft(body.start, `{${guard} `);
      source.prependRight(body.end, ' }');
    }
  }

  return finishSourceTransform(source, recordMap);
}

// ---------------------------------------------------------------------------
// Python loop protection
// ---------------------------------------------------------------------------

/**
 * Inject loop protection into Python code.
 *
 * Strategy: Before each `for` or `while` loop, initialize a counter.
 * At the start of the loop body (the indented block), inject a guard
 * matching the body's actual indentation (2-space, 4-space, or tabs).
 */
export function injectPythonLoopProtection(code: string, maxIterations: number = DEFAULT_MAX_ITERATIONS): string {
  return injectPythonLoopProtectionWithLineMap(code, maxIterations).code;
}

export interface PythonLoopProtectionResult {
  code: string;
  /**
   * Generated-line -> original-line map. Python loop protection inserts
   * counter/guard lines, so runtime frame line numbers need this map
   * before they are rendered as inline output next to source code.
   */
  sourceLineMap: Record<number, number>;
}

function detectPythonBodyIndent(lines: readonly string[], headerIndex: number, headerIndent: string): string {
  for (let next = headerIndex + 1; next < lines.length; next++) {
    const candidate = lines[next]!;
    const trimmed = candidate.trimStart();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const candidateIndent = candidate.slice(0, candidate.length - trimmed.length);
    if (candidateIndent.length > headerIndent.length && candidateIndent.startsWith(headerIndent)) {
      return candidateIndent;
    }
    break;
  }
  return `${headerIndent}    `;
}

export function injectPythonLoopProtectionWithLineMap(
  code: string,
  maxIterations: number = DEFAULT_MAX_ITERATIONS
): PythonLoopProtectionResult {
  const lines = code.split('\n');
  const result: string[] = [];
  const sourceLineMap: Record<number, number> = {};
  let loopId = 0;

  const pushGenerated = (line: string, originalLine: number) => {
    result.push(line);
    sourceLineMap[result.length] = originalLine;
  };

  let openQuote: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const originalLine = i + 1;
    const trimmed = line.trimStart();
    const indent = line.slice(0, line.length - trimmed.length);
    // Text inside a docstring is data: a guard injected there would change it.
    const insideString = openQuote !== null;
    openQuote = tripleQuoteAfter(openQuote, line);

    // Detect Python loop headers: `for ...:`, `async for ...:`, or `while ...:` (optional trailing comment).
    const isLoop = !insideString && /^(?:async\s+for|for|while)\s+.+:\s*(?:#.*)?$/.test(trimmed);

    if (isLoop) {
      const id = loopId++;
      const counterVar = `__lp${id}`;
      pushGenerated(`${indent}${counterVar} = 0`, originalLine);
      pushGenerated(line, originalLine);
      const bodyIndent = detectPythonBodyIndent(lines, i, indent);
      pushGenerated(`${bodyIndent}${counterVar} += 1`, originalLine);
      pushGenerated(`${bodyIndent}if ${counterVar} > ${maxIterations}: raise RuntimeError("Loop exceeded ${maxIterations} iterations (line ${i + 1}). Possible infinite loop.")`, originalLine);
    } else {
      pushGenerated(line, originalLine);
    }
  }

  return { code: result.join('\n'), sourceLineMap };
}
