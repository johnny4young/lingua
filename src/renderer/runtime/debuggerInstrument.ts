import { Parser } from 'acorn';
import MagicString from 'magic-string';
import { LEAST_UPPER_BOUND, TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import type { UnassignedBinding } from '../../shared/scopeSnapshot';
import { forEachPatternName, isFunction } from './instrumentAst';
import { analyzeDebugPromotion, type AwaitableDebugTargets } from './debuggerPromotion';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Acorn's exported types are loose; we cast to a structural shape per
// node type as we walk. This is the same pattern Vite plugins use.
type AcornAst = any;
type AcornNode = any;

/**
 * Source instrumentation for the JS/TS debugger.
 *
 * # What this does
 *
 * Takes JS source (already TS-stripped by esbuild-wasm if the user
 * authored TypeScript) and rewrites it so every executable statement
 * is preceded by an `await __lingua_dbg_yield(line, () => locals)`
 * call, which also passes the statement's last line when it spans
 * several. Statements in nested blocks and in bodies that cannot
 * await get a synchronous `__lingua_dbg_reach(line, end, owner)` instead,
 * so the worker knows every line that ran without pausing there. A body
 * with a frame passes its frame token to both, so the worker tells
 * interleaved async calls apart. The worker injects `__lingua_dbg_yield` as a closure parameter
 * (mirror of the existing `__mc` magic-comment helper), so each yield
 * sees the live local-scope binding without us having to rebuild a
 * scope chain at injection time.
 *
 * # Why acorn + magic-string (not esbuild plugin or regex)
 *
 * - **acorn** parses ECMAScript correctly, including async / await /
 *   generators / decorators / class fields / TC39 stage-4 features.
 *   A regex-based approach would corrupt template literals, strings
 *   that contain newlines, and any line that spans multiple
 *   statements (`a = 1; b = 2`).
 * - **magic-string** mutates the source by character index and
 *   produces a JS→JS source map automatically. The instrumenter returns that
 *   map as-is; for TS it is composed with esbuild's TS→JS map so a
 *   breakpoint set in `.ts` line N maps back to TS line N at pause
 *   time.
 * - esbuild's `transform` API does NOT expose AST — only string-level
 *   loaders and parser modes. Not a fit.
 * - Both libs are already transitive via Vite/Rollup; this change
 *   promotes them to direct `dependencies` for clarity.
 *
 * # What gets a yield
 *
 * - Top-level statements in the program body.
 * - Top-level statements inside async function / arrow / method bodies.
 *
 * What does NOT get a yield (intentional — would either break code
 * or yield in places where the user can't reasonably set a breakpoint):
 *
 * - Inside expressions (a yield in the middle of `a + b` would change
 *   evaluation order).
 * - Class field initializers (run before the constructor in a way
 *   that breaks `await` — must stay synchronous).
 * - Synchronous function bodies. Injecting `await` into them would
 *   turn valid code into a SyntaxError unless the whole call graph is
 *   rewritten to async, which is out of scope.
 * - Generator function bodies (yield-await mismatch is hairy; the
 *   user-facing impact is "set the breakpoint on the line that
 *   *calls* the generator instead").
 * - Statements injected by us (idempotency — the `__lingua_dbg_yield`
 *   call is itself a statement; we'd loop forever).
 *
 * # Source map merge
 *
 * When the caller passes `inputMap` (esbuild's
 * TS→JS map from the TypeScript runner), we wrap it in a
 * `@jridgewell/trace-mapping` `TraceMap` and translate every line we
 * see in the AST from the post-transpile JS coordinate space back to
 * the user's TS line via `originalPositionFor`. The translated line
 * is what we inject into the yield helper call AND what we record in
 * `instrumentedLines`, so the worker's breakpoint match against the
 * user-typed breakpoints (which were always TS lines stored in
 * `debuggerStore`) just works.
 *
 * For pure JS (no `inputMap`), the translator is a passthrough — the
 * AST's line numbers are already in the user's coordinate space.
 *
 * # Performance
 *
 * Acorn parse: ~5-15 ms for a 200 LOC program. magic-string mutate:
 * <1 ms. Worker yield call when no breakpoint matches: a single
 * `Set.has` + `await Promise.resolve()` — about 1 µs. The fast path
 * is "no breakpoints set for this run" — when the breakpoint set is
 * empty we skip instrumentation entirely (caller-controlled flag).
 *
 * # Reference
 *
 * `docs/DEBUGGER_ADR.md`.
 */

export interface InstrumentResult {
  /** Instrumented JS code, ready to send to the worker. */
  code: string;
  /**
   * JSON-encoded map for this JS→JS pass. The runner includes it ahead of
   * its transpile/transform maps in the worker's source-coordinate chain.
   */
  map: string;
  /**
   * Lines that received a yield. Used by the runner to short-circuit
   * the pause loop when the worker yields on a line that nobody asked
   * about.
   */
  instrumentedLines: number[];
  /**
   * User-source lines inside synchronous function bodies or class static
   * blocks that stayed non-awaitable to preserve execution semantics, minus
   * any line that also has an instrumented yield.
   */
  nonPromotedLines: number[];
}

export interface InstrumentOptions {
  /**
   * The yield helper's parameter name in the generated code. The
   * worker injects this as a closure parameter on the
   * `AsyncFunction` constructor so the user's code does not have to
   * import anything.
   *
   * Default: `__lingua_dbg_yield`. Tests override to assert the
   * symbol travels end-to-end.
   */
  yieldHelperName?: string;
  /**
   * When supplied, this is the upstream esbuild
   * TS→JS source map. We wrap it in `@jridgewell/trace-mapping` and
   * translate every JS line the AST yields to the original TS line
   * before injecting the yield call. The yield helper therefore fires
   * with the TS line, which the worker matches directly against the
   * user's TS-line breakpoints stored in `debuggerStore`.
   */
  inputMap?: string;
  /**
   * Source filename used by acorn errors and the magic-string source
   * map. Cosmetic — the worker doesn't read it.
   */
  filename?: string;
}

const DEFAULT_HELPER_NAME = '__lingua_dbg_yield';
const REACH_HELPER_NAME = '__lingua_dbg_reach';
const RESUME_HELPER_NAME = '__lingua_dbg_at';
const BOX_HELPER_NAME = '__lingua_dbg_box';
const UNBOX_HELPER_NAME = '__lingua_dbg_unbox';
/** Each invocation's frame, passed to its yields, reaches and pop, so interleaved async calls never share one. */
const FRAME_TOKEN = '__lingua_dbg_f';

/**
 * Line translator. JS line in, user-source line
 * out. Passes through when no input map was provided (pure-JS path).
 * A failed lookup (e.g. line outside any segment in the map) falls
 * back to returning the JS line, which is strictly less surprising
 * than dropping the yield entirely — the user still pauses, just at
 * the post-transpile coordinate instead of the original.
 */
export type LineTranslator = (jsLine: number, jsColumn?: number) => number;

export function buildLineTranslator(inputMap: string | undefined): LineTranslator {
  if (!inputMap) {
    return (line) => line;
  }
  let tracer: TraceMap;
  try {
    tracer = new TraceMap(inputMap);
  } catch {
    // Malformed input map — defensive fallback to passthrough rather
    // than letting the constructor exception poison the run.
    return (line) => line;
  }
  return (jsLine, jsColumn = 0) => {
    if (!Number.isInteger(jsLine) || jsLine <= 0) return jsLine;
    const col = Number.isInteger(jsColumn) && jsColumn >= 0 ? jsColumn : 0;
    try {
      const exact = originalPositionFor(tracer, { line: jsLine, column: col });
      if (typeof exact.line === 'number' && exact.line > 0) {
        return exact.line;
      }
      const next = originalPositionFor(tracer, {
        line: jsLine,
        column: col,
        bias: LEAST_UPPER_BOUND,
      });
      if (typeof next.line === 'number' && next.line > 0) {
        return next.line;
      }
      if (col > 0) {
        const lineStart = originalPositionFor(tracer, {
          line: jsLine,
          column: 0,
          bias: LEAST_UPPER_BOUND,
        });
        if (typeof lineStart.line === 'number' && lineStart.line > 0) {
          return lineStart.line;
        }
      }
    } catch {
      // ignore — map lookup is best-effort.
    }
    return jsLine;
  };
}

const SKIPPED_LOCAL_IDENTIFIERS = new Set([
  '__mc',
  DEFAULT_HELPER_NAME,
  '__lingua_dbg_frame',
  '__lingua_dbg_pop',
  REACH_HELPER_NAME,
  RESUME_HELPER_NAME,
  BOX_HELPER_NAME,
  UNBOX_HELPER_NAME,
  '__lingua_dbg_locals',
  'arguments',
]);

const localsByScopeNode = new WeakMap<AcornNode, string[]>();

function collectScopeNodeLocals(scopeNode: AcornNode): string[] {
  if (!scopeNode) return [];
  const cached = localsByScopeNode.get(scopeNode);
  if (cached) return cached;

  const seen = new Set<string>();
  const add = (name: string): void => {
    if (!SKIPPED_LOCAL_IDENTIFIERS.has(name)) seen.add(name);
  };

  if (scopeNode.type === 'CatchClause') {
    if (scopeNode.param) forEachPatternName(scopeNode.param, add);
  } else if (scopeNode.type === 'ForStatement') {
    if (scopeNode.init?.type === 'VariableDeclaration') {
      for (const decl of scopeNode.init.declarations ?? []) {
        forEachPatternName(decl.id, add);
      }
    }
  } else if (scopeNode.type === 'ForInStatement' || scopeNode.type === 'ForOfStatement') {
    if (scopeNode.left?.type === 'VariableDeclaration') {
      for (const decl of scopeNode.left.declarations ?? []) {
        forEachPatternName(decl.id, add);
      }
    } else if (scopeNode.left) {
      forEachPatternName(scopeNode.left, add);
    }
  } else {
    const params = (scopeNode as { params?: AcornNode[] }).params;
    if (Array.isArray(params)) {
      for (const param of params) forEachPatternName(param, add);
    }

    const statements =
      scopeNode.type === 'SwitchCase'
        ? ((scopeNode as { consequent?: AcornNode[] }).consequent ?? [])
        : Array.isArray((scopeNode as { body?: AcornNode | AcornNode[] }).body)
          ? ((scopeNode as { body: AcornNode[] }).body)
          : (((scopeNode as { body?: { body?: AcornNode[] } }).body)?.body ?? []);

    for (const stmt of statements) {
      if (!stmt) continue;
      switch (stmt.type) {
        case 'VariableDeclaration': {
          const decls = (stmt as { declarations: AcornNode[] }).declarations;
          for (const decl of decls) {
            forEachPatternName((decl as { id: AcornNode }).id, add);
          }
          break;
        }
        case 'FunctionDeclaration': {
          const id = (stmt as { id: AcornNode | null }).id;
          if (id) forEachPatternName(id, add);
          break;
        }
        case 'ClassDeclaration': {
          const id = (stmt as { id: AcornNode | null }).id;
          if (id) forEachPatternName(id, add);
          break;
        }
      }
      collectAssignmentIdentifiers(stmt, add);
    }
  }

  const names = [...seen];
  localsByScopeNode.set(scopeNode, names);
  return names;
}

/**
 * Local-scope discovery: walk the AST and collect the names declared
 * directly in the enclosing function / program body. The yield helper
 * receives a thunk that returns these as `{ name: value }` so the
 * Variables panel can render them without re-walking the scope chain
 * inside the worker.
 *
 * # Why a thunk instead of a snapshot
 *
 * The yield happens BEFORE the statement executes. If we passed an
 * eager `{ ...locals }` we'd capture pre-statement values; the user
 * expects to see the values AS OF the breakpoint line about to run.
 * The thunk closure is evaluated by the worker only when a pause
 * actually occurs, picking up live bindings.
 *
 * # Identifiers we collect
 *
 * - `let` / `const` / `var` declared in the same body.
 * - Function parameters (including destructuring + defaults).
 * - Function declarations hoisted into the body.
 *
 * # Identifiers we skip
 *
 * - Imports (already global in the worker; renaming them is risky).
 * - Globals injected by us (`__mc`, `__lingua_dbg_yield`).
 * - Anything declared inside nested blocks the user would have to
 *   step into (TDZ semantics on `let` make eager capture wrong).
 */
export function collectLocalIdentifiers(node: AcornNode, extraScopes: readonly AcornNode[] = []): string[] {
  const seen = new Set<string>();
  for (const name of collectScopeNodeLocals(node)) seen.add(name);
  for (const scope of extraScopes) {
    for (const name of collectScopeNodeLocals(scope)) seen.add(name);
  }
  return [...seen];
}

interface LexicalDeclaration extends UnassignedBinding {
  /** Source offset of the declaring statement. */
  start: number;
}

const lexicalByBody = new WeakMap<AcornNode, LexicalDeclaration[]>();

/** Each `const`, `let` or `class` the body declares, with its statement's offset and source line. */
function lexicalDeclarations(node: AcornNode, translateLine: LineTranslator): LexicalDeclaration[] {
  const cached = lexicalByBody.get(node);
  if (cached) return cached;
  const declared: LexicalDeclaration[] = [];
  const statements =
    node.type === 'SwitchCase'
      ? ((node as { consequent?: AcornNode[] }).consequent ?? [])
      : Array.isArray((node as { body?: AcornNode | AcornNode[] }).body)
        ? (node as { body: AcornNode[] }).body
        : (((node as { body?: { body?: AcornNode[] } }).body)?.body ?? []);
  for (const stmt of statements) {
    const line = translateLine(stmt?.loc?.start.line ?? 0, stmt?.loc?.start.column);
    if (!Number.isInteger(line) || line <= 0) continue;
    const kind = (stmt as { kind?: string }).kind;
    const add = (lexicalKind: UnassignedBinding['kind']) => (name: string) => declared.push({ name, kind: lexicalKind, line, start: stmt.start });
    if (stmt.type === 'VariableDeclaration' && (kind === 'const' || kind === 'let')) {
      for (const decl of (stmt as { declarations: AcornNode[] }).declarations) forEachPatternName((decl as { id: AcornNode }).id, add(kind));
    } else if (stmt.type === 'ClassDeclaration' && (stmt as { id: AcornNode | null }).id) {
      forEachPatternName((stmt as { id: AcornNode }).id, add('class'));
    }
  }
  lexicalByBody.set(node, declared);
  return declared;
}

function collectAssignmentIdentifiers(
  node: AcornNode,
  add: (name: string) => void
): void {
  if (!node || typeof node !== 'object') return;
  if (isFunctionLike(node) && node.type !== 'MethodDefinition') return;

  switch (node.type) {
    case 'AssignmentExpression':
      forEachPatternName((node as { left: AcornNode }).left, add, { memberObjects: true });
      break;
    case 'UpdateExpression':
      forEachPatternName((node as { argument: AcornNode }).argument, add, { memberObjects: true });
      break;
  }

  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAcornNode(item)) collectAssignmentIdentifiers(item as AcornNode, add);
      }
    } else if (isAcornNode(value)) {
      collectAssignmentIdentifiers(value as AcornNode, add);
    }
  }
}

function markAwaitableDebugFunctions(
  ast: AcornNode,
  ms: MagicString,
  targets: AwaitableDebugTargets
): void {
  const stack: AcornNode[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!isAcornNode(node)) continue;
    if (
      targets.nodes.has(node) &&
      (node as { async?: boolean }).async !== true &&
      typeof node.start === 'number'
    ) {
      ms.appendLeft(node.start, 'async ');
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAcornNode(item)) stack.push(item as AcornNode);
        }
      } else if (isAcornNode(value)) {
        stack.push(value as AcornNode);
      }
    }
  }
}

const IDENT_BEFORE_HELPER_RE = /[\p{ID_Continue}$_]$/u;

function leadingSpaceIfNeeded(source: string, index: number): string {
  return index > 0 && IDENT_BEFORE_HELPER_RE.test(source.slice(Math.max(0, index - 2), index)) ? ' ' : '';
}

/**
 * Awaits and unboxes calls to promoted functions, and wraps every await of a
 * body with a frame in `__lingua_dbg_at(await …, owner)`, so the frame is
 * active again when it resumes and a call it starts next counts it as the caller.
 */
function awaitKnownDebugCalls(
  ast: AcornNode,
  ms: MagicString,
  targets: AwaitableDebugTargets
): void {
  // Explicit stack post-order walk: children wrap before parents so nested edits
  // sharing `node.end` (e.g. `await f()`) apply strictly inside-out in MagicString.
  const stack: Array<{ node: AcornNode; owner: string | null; expanded: boolean }> = [
    { node: ast, owner: '1', expanded: false },
  ];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const { node, owner } = entry;
    if (!isAcornNode(node)) continue;

    if (entry.expanded) {
      if (node.type === 'CallExpression' && targets.awaitedCalls.has(node)) {
        const lead = leadingSpaceIfNeeded(ms.original, node.start);
        if (owner) {
          ms.prependRight(node.start, `${lead}${UNBOX_HELPER_NAME}(${RESUME_HELPER_NAME}(await `);
          ms.appendLeft(node.end, `, ${owner}))`);
        } else {
          ms.prependRight(node.start, `${lead}${UNBOX_HELPER_NAME}(await `);
          ms.appendLeft(node.end, ')');
        }
      } else if (node.type === 'AwaitExpression' && owner) {
        const lead = leadingSpaceIfNeeded(ms.original, node.start);
        ms.prependRight(node.start, `${lead}${RESUME_HELPER_NAME}(`);
        ms.appendLeft(node.end, `, ${owner})`);
      }
      continue;
    }

    stack.push({ node, owner, expanded: true });
    const childOwner = isFunction(node)
      ? ownsFrameToken(node, targets)
        ? FRAME_TOKEN
        : null
      : node.type === 'StaticBlock'
        ? null
        : owner;

    const children: Array<{ node: AcornNode; owner: string | null }> = [];
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const nextOwner =
        isFunction(node) && key === 'params'
          ? owner
          : node.type === 'PropertyDefinition' && key === 'value'
            ? null
            : childOwner;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAcornNode(item)) children.push({ node: item as AcornNode, owner: nextOwner });
        }
      } else if (isAcornNode(value)) {
        children.push({ node: value as AcornNode, owner: nextOwner });
      }
    }
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child) stack.push({ ...child, expanded: false });
    }
  }
}

/**
 * Boxes explicit return arguments of promoted sync functions so returning a
 * Promise or thenable resolves immediately without the promoted `async` wrapper
 * implicitly awaiting it.
 */
function boxPromotedReturns(
  ast: AcornNode,
  ms: MagicString,
  targets: AwaitableDebugTargets
): void {
  const stack: Array<{ node: AcornNode; inPromotedFn: boolean }> = [
    { node: ast, inPromotedFn: false },
  ];
  while (stack.length > 0) {
    const { node, inPromotedFn } = stack.pop()!;
    if (!isAcornNode(node)) continue;

    if (node.type === 'ReturnStatement' && inPromotedFn && isAcornNode(node.argument)) {
      const lead = leadingSpaceIfNeeded(ms.original, node.argument.start);
      if (node.argument.type === 'SequenceExpression') {
        ms.prependRight(node.argument.start, `${lead}${BOX_HELPER_NAME}((`);
        ms.appendLeft(node.argument.end, '))');
      } else {
        ms.prependRight(node.argument.start, `${lead}${BOX_HELPER_NAME}(`);
        ms.appendLeft(node.argument.end, ')');
      }
    }

    const bodyInPromoted = isFunction(node) ? targets.nodes.has(node) : inPromotedFn;
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const nextInPromoted = isFunction(node) && key === 'params' ? inPromotedFn : bodyInPromoted;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAcornNode(item)) stack.push({ node: item as AcornNode, inPromotedFn: nextInPromoted });
        }
      } else if (isAcornNode(value)) {
        stack.push({ node: value as AcornNode, inPromotedFn: nextInPromoted });
      }
    }
  }
}

/**
 * Walk every function / arrow / program body and inject a yield call
 * before each statement. The walker is iterative (queue-based) to
 * avoid stack overflow on deeply-nested user code.
 */
function instrumentBodies(
  ast: AcornNode,
  ms: MagicString,
  helperName: string,
  recordedLines: Set<number>,
  translateLine: LineTranslator,
  awaitableTargets: AwaitableDebugTargets,
  inferredNames: WeakMap<AcornNode, string>
): void {
  const queue: AcornNode[] = [ast];

  const instrumentNestedBranch = (
    branch: AcornNode | null | undefined,
    ownerFn: AcornNode,
    scopes: readonly AcornNode[],
    allowAwait: boolean
  ): void => {
    if (!branch) return;
    if (branch.type === 'BlockStatement') {
      instrumentList(branch.body ?? [], ownerFn, [...scopes, branch], allowAwait);
      return;
    }
    if (allowAwait && runsAsStatement(branch) && branch.type !== 'EmptyStatement') {
      const yieldExpr = buildYieldCall(branch, recordedLines, ownerFn, scopes, helperName, translateLine, awaitableTargets);
      if (yieldExpr) {
        ms.appendLeft(branch.start, `{ ${yieldExpr}\n`);
        ms.appendLeft(branch.end, ' }');
      }
    }
    instrumentControlChildren(branch, ownerFn, scopes, allowAwait);
  };

  const instrumentControlChildren = (
    stmt: AcornNode,
    ownerFn: AcornNode,
    scopes: readonly AcornNode[],
    allowAwait: boolean
  ): void => {
    if (!allowAwait) {
      collectChildFunctions(stmt, queue);
      return;
    }
    switch (stmt.type) {
      case 'BlockStatement':
        instrumentList(stmt.body ?? [], ownerFn, [...scopes, stmt], allowAwait);
        return;
      case 'LabeledStatement':
        if (stmt.body) instrumentControlChildren(stmt.body, ownerFn, scopes, allowAwait);
        return;
      case 'IfStatement':
        if (stmt.test) collectChildFunctions(stmt.test, queue);
        instrumentNestedBranch(stmt.consequent, ownerFn, scopes, allowAwait);
        if (stmt.alternate) {
          if (stmt.alternate.type === 'IfStatement') {
            instrumentControlChildren(stmt.alternate, ownerFn, scopes, allowAwait);
          } else {
            instrumentNestedBranch(stmt.alternate, ownerFn, scopes, allowAwait);
          }
        }
        return;
      case 'ForStatement':
        if (stmt.init) collectChildFunctions(stmt.init, queue);
        if (stmt.test) collectChildFunctions(stmt.test, queue);
        if (stmt.update) collectChildFunctions(stmt.update, queue);
        instrumentNestedBranch(stmt.body, ownerFn, [...scopes, stmt], allowAwait);
        return;
      case 'ForInStatement':
      case 'ForOfStatement':
        if (stmt.left) collectChildFunctions(stmt.left, queue);
        if (stmt.right) collectChildFunctions(stmt.right, queue);
        instrumentNestedBranch(stmt.body, ownerFn, [...scopes, stmt], allowAwait);
        return;
      case 'WhileStatement':
      case 'DoWhileStatement':
        if (stmt.test) collectChildFunctions(stmt.test, queue);
        instrumentNestedBranch(stmt.body, ownerFn, scopes, allowAwait);
        return;
      case 'WithStatement':
        if (stmt.object) collectChildFunctions(stmt.object, queue);
        instrumentNestedBranch(stmt.body, ownerFn, scopes, allowAwait);
        return;
      case 'TryStatement':
        if (stmt.block) instrumentList(stmt.block.body ?? [], ownerFn, [...scopes, stmt.block], allowAwait);
        if (stmt.handler?.body) {
          instrumentList(
            stmt.handler.body.body ?? [],
            ownerFn,
            [...scopes, stmt.handler, stmt.handler.body],
            allowAwait
          );
        }
        if (stmt.finalizer) {
          instrumentList(stmt.finalizer.body ?? [], ownerFn, [...scopes, stmt.finalizer], allowAwait);
        }
        return;
      case 'SwitchStatement':
        if (stmt.discriminant) collectChildFunctions(stmt.discriminant, queue);
        for (const switchCase of stmt.cases ?? []) {
          if (switchCase.test) collectChildFunctions(switchCase.test, queue);
          instrumentList(switchCase.consequent ?? [], ownerFn, [...scopes, switchCase], allowAwait);
        }
        return;
      default:
        collectChildFunctions(stmt, queue);
    }
  };

  const instrumentList = (
    statements: AcornNode[],
    ownerFn: AcornNode,
    scopes: readonly AcornNode[],
    allowAwait: boolean
  ): void => {
    for (const stmt of statements) {
      if (allowAwait) {
        injectYieldBefore(stmt, ms, helperName, recordedLines, ownerFn, scopes, translateLine, awaitableTargets);
      }
      if (isFunctionLike(stmt)) {
        queue.push(stmt);
      } else {
        instrumentControlChildren(stmt, ownerFn, scopes, allowAwait);
      }
    }
  };

  while (queue.length > 0) {
    const node = queue.shift()!;
    const body = bodyStatements(node);
    const allowAwait = canAwaitInBody(node, awaitableTargets);
    wrapAsyncFunctionBody(node, ms, translateLine, awaitableTargets, inferredNames);

    instrumentList(body, node, [], allowAwait);

    if (body.length === 0) {
      // Even when the parent has no body statements, an arrow-with-
      // expression-body might sit here and contain functions deeper.
      collectChildFunctions(node, queue);
    } else {
      // A function in a parameter default needs its own frame token, since reach markers name it.
      for (const param of (node as { params?: AcornNode[] }).params ?? []) collectChildFunctions(param, queue);
    }
  }
}

function bodyStatements(node: AcornNode): AcornNode[] {
  // Program: body is an array directly.
  if (node.type === 'Program') {
    return ((node as { body: AcornNode[] }).body ?? []) as AcornNode[];
  }
  // FunctionDeclaration / FunctionExpression / ArrowFunctionExpression /
  // MethodDefinition value: body is a BlockStatement; its body is the
  // statement list.
  const body = (node as { body?: AcornNode | AcornNode[] }).body;
  if (!body || Array.isArray(body)) {
    return Array.isArray(body) ? (body as AcornNode[]) : [];
  }
  if ((body as AcornNode).type === 'BlockStatement') {
    return ((body as { body: AcornNode[] }).body ?? []) as AcornNode[];
  }
  return [];
}

function buildYieldCall(
  stmt: AcornNode,
  recordedLines: Set<number>,
  parent: AcornNode,
  extraScopes: readonly AcornNode[],
  helperName: string,
  translateLine: LineTranslator,
  awaitableTargets: AwaitableDebugTargets
): string | null {
  if (!runsAsStatement(stmt)) return null;
  if (
    parent.type === 'FunctionDeclaration' ||
    parent.type === 'FunctionExpression'
  ) {
    if ((parent as { generator?: boolean }).generator) return null;
  }
  if (!canAwaitInBody(parent, awaitableTargets)) return null;

  const jsLine = stmt.loc?.start.line ?? 0;
  if (jsLine === 0) return null;

  const userLine = translateLine(jsLine, stmt.loc?.start.column);
  if (!Number.isInteger(userLine) || userLine <= 0) return null;

  const localObject = buildLocalSnapshotExpression(collectLocalIdentifiers(parent, extraScopes));
  const endLine = ownEndLine(stmt, userLine, translateLine);
  const pendingSources = [parent, ...extraScopes];
  const pendingSeen = new Set<string>();
  const pending: UnassignedBinding[] = [];
  for (const scopeNode of pendingSources) {
    for (const binding of lexicalDeclarations(scopeNode, translateLine)) {
      if (binding.start >= stmt.start && !pendingSeen.has(binding.name)) {
        pendingSeen.add(binding.name);
        pending.push({ name: binding.name, kind: binding.kind, line: binding.line });
      }
    }
  }
  const pendingArg = pending.length > 0 ? `, ${JSON.stringify(JSON.stringify(pending))}` : '';
  const endArg = ownsFrameToken(parent, awaitableTargets)
    ? `, ${endLine}${pendingArg || ', undefined'}, ${FRAME_TOKEN}`
    : endLine > userLine || pendingArg
      ? `, ${endLine}${pendingArg}`
      : '';

  recordedLines.add(userLine);
  return `${RESUME_HELPER_NAME}(await ${helperName}(${userLine}, () => ${localObject}${endArg}));`;
}

function injectYieldBefore(
  stmt: AcornNode,
  ms: MagicString,
  helperName: string,
  recordedLines: Set<number>,
  parent: AcornNode,
  extraScopes: readonly AcornNode[],
  translateLine: LineTranslator,
  awaitableTargets: AwaitableDebugTargets
): void {
  const yieldExpr = buildYieldCall(stmt, recordedLines, parent, extraScopes, helperName, translateLine, awaitableTargets);
  if (!yieldExpr) return;
  ms.appendLeft(stmt.start, `${yieldExpr}\n`);
}

/**
 * The last line a statement covers on its own: up to the line before its
 * first nested statement, which reports itself when it runs.
 */
export function ownEndLine(stmt: AcornNode, userLine: number, translateLine: LineTranslator): number {
  const start = stmt.loc?.start.line ?? 0;
  let end = stmt.loc?.end.line ?? start;
  if (end <= start) return userLine;
  const nested = firstNestedStatementLine(stmt);
  if (nested !== null) end = Math.min(end, Math.max(start, nested - 1));
  if (end <= start) return userLine;
  const translated = translateLine(end);
  return Number.isInteger(translated) && translated > userLine ? translated : userLine;
}

function statementList(node: AcornNode): AcornNode[] | null {
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock' || node.type === 'Program') {
    return (node as { body: AcornNode[] }).body;
  }
  if (node.type === 'SwitchCase') return (node as { consequent: AcornNode[] }).consequent;
  return null;
}

function firstNestedStatementLine(node: AcornNode): number | null {
  let first: number | null = null;
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    for (const item of Array.isArray(value) ? value : [value]) {
      if (!isAcornNode(item)) continue;
      const list = statementList(item);
      const line = list ? (list[0]?.loc?.start.line ?? null) : firstNestedStatementLine(item);
      if (line !== null && (first === null || line < first)) first = line;
    }
  }
  return first;
}

/** Hoisted declarations and directives never run as statements of their own. */
function runsAsStatement(stmt: AcornNode): boolean {
  if ((stmt as { directive?: string }).directive !== undefined) return false;
  return !(
    stmt.type === 'FunctionDeclaration' ||
    stmt.type === 'ClassDeclaration' ||
    stmt.type === 'ImportDeclaration' ||
    stmt.type === 'ExportAllDeclaration' ||
    stmt.type === 'ExportNamedDeclaration' ||
    stmt.type === 'ExportDefaultDeclaration'
  );
}

/**
 * Marks every statement the yields do not cover (nested blocks, and bodies
 * that cannot await) with a synchronous reach call. `owner` names the
 * enclosing body's debugger frame, so the call may move that frame's line.
 */
function injectReachMarkers(
  ast: AcornNode,
  ms: MagicString,
  translateLine: LineTranslator,
  awaitableTargets: AwaitableDebugTargets,
  nonPromotedLineSet: Set<number>
): void {
  const recordNonPromotedRange = (stmt: AcornNode): void => {
    if (!runsAsStatement(stmt) || stmt.type === 'EmptyStatement' || stmt.type === 'BlockStatement') return;
    const jsLine = stmt.loc?.start.line ?? 0;
    const userLine = jsLine > 0 ? translateLine(jsLine, stmt.loc?.start.column) : 0;
    if (!Number.isInteger(userLine) || userLine <= 0) return;
    const end = ownEndLine(stmt, userLine, translateLine);
    for (let line = userLine; line <= end; line += 1) {
      nonPromotedLineSet.add(line);
    }
  };

  const recordNonPromotedExpressionLines = (expr: AcornNode): void => {
    const startLine = expr.loc?.start.line ?? 0;
    const endLine = expr.loc?.end.line ?? startLine;
    if (startLine <= 0) return;

    const excludedRanges: Array<{ start: number; end: number }> = [];
    const outerNodeCols = new Map<number, number>();
    const walk: AcornNode[] = [expr];

    while (walk.length > 0) {
      const current = walk.pop()!;
      if (!isAcornNode(current)) continue;
      if (isFunction(current)) {
        const fnStart = current.loc?.start.line ?? 0;
        const fnEnd = current.loc?.end.line ?? fnStart;
        if (fnStart > 0) {
          if (!outerNodeCols.has(fnStart)) outerNodeCols.set(fnStart, current.loc.start.column);
          excludedRanges.push({ start: fnStart, end: fnEnd });
        }
        continue;
      }
      if (current.type === 'StaticBlock') {
        const sbStart = current.loc?.start.line ?? 0;
        const sbEnd = current.loc?.end.line ?? sbStart;
        if (sbStart > 0) excludedRanges.push({ start: sbStart, end: sbEnd });
        continue;
      }
      const nodeStart = current.loc?.start.line ?? 0;
      if (nodeStart > 0 && !outerNodeCols.has(nodeStart)) {
        outerNodeCols.set(nodeStart, current.loc.start.column);
      }
      for (const key of Object.keys(current)) {
        if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
        const value = (current as unknown as Record<string, unknown>)[key];
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isAcornNode(item)) walk.push(item as AcornNode);
          }
        } else if (isAcornNode(value)) {
          walk.push(value as AcornNode);
        }
      }
    }

    for (let jsLine = startLine; jsLine <= endLine; jsLine += 1) {
      const inExcluded = excludedRanges.some((range) => jsLine >= range.start && jsLine <= range.end);
      if (inExcluded && !outerNodeCols.has(jsLine)) continue;
      const userLine = translateLine(jsLine, outerNodeCols.get(jsLine));
      if (Number.isInteger(userLine) && userLine > 0) {
        nonPromotedLineSet.add(userLine);
      }
    }
  };

  // `owner` is the reach call's last argument: 0 for a body without a frame, 1 for the top level, else the body's frame token.
  const stack: Array<{ node: AcornNode; owner: string; yields: boolean; inSyncContext: boolean }> = [
    { node: ast, owner: '1', yields: true, inSyncContext: false },
  ];
  while (stack.length > 0) {
    const { node, owner, yields, inSyncContext } = stack.pop()!;
    if (isFunctionLike(node) && node.type !== 'MethodDefinition') {
      // A body that can await gets yields before its own statements and keeps a frame.
      const awaits = canAwaitInBody(node, awaitableTargets);
      const body = (node as { body?: AcornNode }).body;
      const own = ownsFrameToken(node, awaitableTargets) ? FRAME_TOKEN : '0';
      if (body && isAcornNode(body)) {
        if (!awaits && body.type !== 'BlockStatement') {
          recordNonPromotedExpressionLines(body);
        }
        stack.push({ node: body, owner: own, yields: awaits, inSyncContext: !awaits });
      }
      for (const param of (node as { params?: AcornNode[] }).params ?? []) {
        stack.push({ node: param, owner, yields: false, inSyncContext });
      }
      continue;
    }
    const list = statementList(node);
    if (list) {
      for (const stmt of list) {
        const jsLine = stmt.loc?.start.line ?? 0;
        const userLine = jsLine > 0 ? translateLine(jsLine, stmt.loc?.start.column) : 0;
        if (!yields && runsAsStatement(stmt) && Number.isInteger(userLine) && userLine > 0) {
          const end = ownEndLine(stmt, userLine, translateLine);
          ms.appendLeft(stmt.start, `${REACH_HELPER_NAME}(${userLine}, ${end}, ${owner});\n`);
          if (inSyncContext) {
            for (let line = userLine; line <= end; line += 1) {
              nonPromotedLineSet.add(line);
            }
          }
        }
      }
    }
    if (!yields && inSyncContext) {
      if (node.type === 'IfStatement') {
        if (isAcornNode(node.consequent) && node.consequent.type !== 'BlockStatement') {
          recordNonPromotedRange(node.consequent);
        }
        if (isAcornNode(node.alternate) && node.alternate.type !== 'BlockStatement') {
          recordNonPromotedRange(node.alternate);
        }
      } else if (
        node.type === 'ForStatement' ||
        node.type === 'ForInStatement' ||
        node.type === 'ForOfStatement' ||
        node.type === 'WhileStatement' ||
        node.type === 'DoWhileStatement' ||
        node.type === 'LabeledStatement'
      ) {
        if (isAcornNode(node.body) && node.body.type !== 'BlockStatement') {
          recordNonPromotedRange(node.body);
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      for (const item of Array.isArray(value) ? value : [value]) {
        if (!isAcornNode(item)) continue;
        if (item.type === 'StaticBlock') {
          stack.push({ node: item, owner: '0', yields: false, inSyncContext: true });
        } else {
          stack.push({ node: item, owner, yields, inSyncContext });
        }
      }
    }
  }
}

function canAwaitInBody(parent: AcornNode, awaitableTargets: AwaitableDebugTargets): boolean {
  if (parent.type === 'Program') return true;
  if (
    parent.type === 'FunctionDeclaration' ||
    parent.type === 'FunctionExpression' ||
    parent.type === 'ArrowFunctionExpression'
  ) {
    return (
      (parent as { async?: boolean }).async === true ||
      awaitableTargets.nodes.has(parent)
    ) &&
      (parent as { generator?: boolean }).generator !== true;
  }
  return false;
}

export function buildLocalSnapshotExpression(localNames: string[]): string {
  const safeNames = localNames.filter((name) => /^[$_a-zA-Z][$_a-zA-Z0-9]*$/.test(name));
  if (safeNames.length === 0) return '({})';

  const assignments = safeNames
    .map(
      (name) =>
        `try { __lingua_dbg_locals[${JSON.stringify(name)}] = ${name}; } catch {}`
    )
    .join(' ');

  return `(() => { const __lingua_dbg_locals = {}; ${assignments} return __lingua_dbg_locals; })()`;
}

function wrapAsyncFunctionBody(
  node: AcornNode,
  ms: MagicString,
  translateLine: LineTranslator,
  awaitableTargets: AwaitableDebugTargets,
  inferredNames: WeakMap<AcornNode, string>
): void {
  if (!ownsFrameToken(node, awaitableTargets)) return;
  const body = (node as { body: AcornNode }).body;

  const functionName = functionDisplayName(node, inferredNames);
  const jsLine = node.loc?.start.line ?? 0;
  // Frame headers also report user source lines so
  // the call-stack panel matches the TS line the user sees in Monaco.
  const userLine = translateLine(jsLine, node.loc?.start.column);
  ms.appendLeft(
    body.start + 1,
    `\nconst ${FRAME_TOKEN} = __lingua_dbg_frame(${JSON.stringify(functionName)}, ${userLine});\ntry {`
  );
  ms.prependRight(body.end - 1, `\n} finally { __lingua_dbg_pop(${FRAME_TOKEN}); }\n`);
}

/** A function body that can await gets a debugger frame of its own, held in its frame token. */
function ownsFrameToken(node: AcornNode, awaitableTargets: AwaitableDebugTargets): boolean {
  if (node.type === 'Program' || !canAwaitInBody(node, awaitableTargets)) return false;
  return (node as { body?: AcornNode }).body?.type === 'BlockStatement';
}

function keyDisplayName(key: AcornNode | null | undefined, computed?: boolean): string | null {
  if (!key || computed) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number')) {
    return String(key.value);
  }
  return null;
}

function collectInferredFunctionNames(ast: AcornNode): WeakMap<AcornNode, string> {
  const names = new WeakMap<AcornNode, string>();
  const visit = (node: AcornNode): void => {
    if (!isAcornNode(node)) return;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && isFunctionLike(node.init)) {
      names.set(node.init, node.id.name);
    } else if (node.type === 'AssignmentPattern' && node.left?.type === 'Identifier' && isFunctionLike(node.right)) {
      names.set(node.right, node.left.name);
    } else if (node.type === 'AssignmentExpression' && isFunctionLike(node.right)) {
      if (node.left?.type === 'Identifier') names.set(node.right, node.left.name);
      else if (node.left?.type === 'MemberExpression') {
        const prop = keyDisplayName(node.left.property, node.left.computed);
        if (prop) names.set(node.right, prop);
      }
    } else if (
      (node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') &&
      isFunctionLike(node.value)
    ) {
      const prop = keyDisplayName(node.key, node.computed);
      if (prop) names.set(node.value, prop);
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAcornNode(item)) visit(item);
        }
      } else if (isAcornNode(value)) {
        visit(value);
      }
    }
  };
  visit(ast);
  return names;
}

function functionDisplayName(node: AcornNode, inferredNames: WeakMap<AcornNode, string>): string {
  const id = (node as { id?: { name?: string } | null }).id;
  return id?.name ?? inferredNames.get(node) ?? '<anonymous>';
}

function collectChildFunctions(node: AcornNode, queue: AcornNode[]): void {
  // Iterate the node's own properties looking for child AST nodes
  // that are function-like or contain blocks worth descending into.
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isFunctionLike(item)) queue.push(item as AcornNode);
        else if (isAcornNode(item)) collectChildFunctions(item as AcornNode, queue);
      }
    } else if (isFunctionLike(value)) {
      queue.push(value as AcornNode);
    } else if (isAcornNode(value)) {
      collectChildFunctions(value as AcornNode, queue);
    }
  }
}

function isAcornNode(value: unknown): value is AcornNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function isFunctionLike(value: unknown): boolean {
  if (!isAcornNode(value)) return false;
  return (
    value.type === 'FunctionDeclaration' ||
    value.type === 'FunctionExpression' ||
    value.type === 'ArrowFunctionExpression' ||
    value.type === 'MethodDefinition'
  );
}

/**
 * Public entry point. Returns the instrumented code and a composed
 * source map (or empty string when the input map is omitted). Throws
 * `SyntaxError` from acorn if the user's code is malformed — the
 * caller surfaces this as the same shape esbuild already returns
 * from a transpile failure.
 */
export function instrumentForDebugger(
  code: string,
  options: InstrumentOptions = {}
): InstrumentResult {
  const helperName = options.yieldHelperName ?? DEFAULT_HELPER_NAME;
  const filename = options.filename ?? 'user-code.js';

  const ast: AcornAst = Parser.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });

  const ms = new MagicString(code, { filename });
  const recordedLines = new Set<number>();
  const nonPromotedLineSet = new Set<number>();
  const translateLine = buildLineTranslator(options.inputMap);
  const awaitableTargets = analyzeDebugPromotion(ast);
  const inferredNames = collectInferredFunctionNames(ast);
  markAwaitableDebugFunctions(ast, ms, awaitableTargets);
  awaitKnownDebugCalls(ast, ms, awaitableTargets);
  boxPromotedReturns(ast, ms, awaitableTargets);
  instrumentBodies(ast, ms, helperName, recordedLines, translateLine, awaitableTargets, inferredNames);
  injectReachMarkers(ast, ms, translateLine, awaitableTargets, nonPromotedLineSet);

  const map = ms.generateMap({
    source: filename,
    includeContent: true,
    hires: true,
  });

  const generatedCode = ms.toString();
  const mapText = map.toString();

  return {
    code: generatedCode,
    // magic-string's SourceMap.toString() inlines the map JSON; we
    // return JSON-encoded text so the caller can compose with
    // esbuild's upstream map without losing precision.
    map: mapText,
    instrumentedLines: [...recordedLines].sort((a, b) => a - b),
    nonPromotedLines: [...nonPromotedLineSet]
      .filter((line) => !recordedLines.has(line))
      .sort((a, b) => a - b),
  };
}
