import { forEachPatternName, isFunction, isNode, MAX_NESTING, type AcornNode } from './instrumentAst';

export interface AwaitableDebugTargets {
  /** Synchronous candidate function nodes safely promoted to `async`. */
  nodes: WeakSet<AcornNode>;
  /** Every `CallExpression` whose callee resolved to a promoted binding (including those inside `AwaitExpression`). */
  awaitedCalls: WeakSet<AcornNode>;
}

interface CandidateCall {
  callNode: AcornNode;
  caller: 'awaitable' | CandidateInfo;
}

interface CandidateInfo {
  node: AcornNode;
  bindings: Set<Binding>;
  calls: CandidateCall[];
  unsafe: boolean;
}

interface Binding {
  name: string;
  scope: Scope;
  declarations: number;
  reassigned: boolean;
  exported: boolean;
  candidate: CandidateInfo | null;
}

interface Scope {
  parent: Scope | null;
  kind: 'program' | 'function' | 'block';
  bindings: Map<string, Binding>;
  poisoned: boolean;
}

type AwaitContext = 'awaitable' | 'non-awaitable' | CandidateInfo;

interface ArgumentsOwner {
  candidate: CandidateInfo;
  stopScope: Scope | null;
}

function isArgumentsShadowed(scope: Scope, stopScope: Scope | null): boolean {
  let current: Scope | null = scope;
  while (current && current !== stopScope) {
    if (current.bindings.has('arguments')) return true;
    current = current.parent;
  }
  return false;
}

function isSafeArgumentsAccess(node: AcornNode, parent: AcornNode | null): boolean {
  if (parent?.type !== 'MemberExpression' || parent.object !== node) return false;
  if (!parent.computed) {
    return parent.property?.type === 'Identifier' && parent.property.name === 'length';
  }
  return (
    parent.property?.type === 'Literal' &&
    typeof parent.property.value === 'number' &&
    Number.isInteger(parent.property.value) &&
    parent.property.value >= 0
  );
}

function isEligibleSyncCandidate(node: unknown): node is AcornNode {
  if (!isNode(node) || !isFunction(node)) return false;
  if (node.async === true || node.generator === true) return false;
  return node.body?.type === 'BlockStatement';
}

function createScope(parent: Scope | null, kind: Scope['kind']): Scope {
  return { parent, kind, bindings: new Map(), poisoned: false };
}

function nearestVarScope(scope: Scope): Scope {
  let current: Scope | null = scope;
  while (current && current.kind === 'block') {
    current = current.parent;
  }
  return current ?? scope;
}

function resolveBinding(scope: Scope, name: string): Binding | null {
  let current: Scope | null = scope;
  while (current) {
    const found = current.bindings.get(name);
    if (found) return found;
    current = current.parent;
  }
  return null;
}

function invalidateBinding(binding: Binding): void {
  if (binding.candidate) {
    binding.candidate.unsafe = true;
    binding.candidate = null;
  }
}

function declareBinding(
  scope: Scope,
  name: string,
  candidate: CandidateInfo | null,
  exported = false
): Binding {
  const existing = scope.bindings.get(name);
  if (existing) {
    existing.declarations += 1;
    if (exported) existing.exported = true;
    invalidateBinding(existing);
    if (candidate) candidate.unsafe = true;
    return existing;
  }
  const binding: Binding = {
    name,
    scope,
    declarations: 1,
    reassigned: false,
    exported,
    candidate,
  };
  if (candidate) candidate.bindings.add(binding);
  scope.bindings.set(name, binding);
  return binding;
}

/**
 * Finds local synchronous functions that can be safely promoted to `async`
 * without altering runtime semantics. A candidate is promoted only when every
 * reference to its binding is a direct non-optional call from an awaitable or
 * promoted context, with no reassignments, redeclarations, exports, or `eval`
 * in scope.
 */
export function analyzeDebugPromotion(ast: AcornNode): AwaitableDebugTargets {
  let truncated = false;
  const candidates: CandidateInfo[] = [];
  const candidateByNode = new WeakMap<AcornNode, CandidateInfo>();
  const nodeScope = new WeakMap<AcornNode, Scope>();
  const fnNameScope = new WeakMap<AcornNode, Scope>();
  const fnParamScope = new WeakMap<AcornNode, Scope>();
  const fnBodyScope = new WeakMap<AcornNode, Scope>();

  const makeCandidate = (fnNode: AcornNode): CandidateInfo => {
    const existing = candidateByNode.get(fnNode);
    if (existing) return existing;
    const info: CandidateInfo = {
      node: fnNode,
      bindings: new Set(),
      calls: [],
      unsafe: false,
    };
    candidates.push(info);
    candidateByNode.set(fnNode, info);
    return info;
  };

  // Hoist `var` declarations into the owning program or function scope without
  // crossing nested function or class static-block boundaries.
  const collectHoistedVars = (
    node: AcornNode,
    varScope: Scope,
    inExport: boolean,
    depth: number,
    catchParams?: ReadonlySet<string>
  ): void => {
    if (!isNode(node)) return;
    if (depth > MAX_NESTING) {
      truncated = true;
      return;
    }
    if (isFunction(node) || node.type === 'StaticBlock') return;

    if (node.type === 'CatchClause') {
      const nextCatchParams = new Set(catchParams);
      if (node.param) {
        forEachPatternName(node.param, (name) => nextCatchParams.add(name));
        collectHoistedVars(node.param, varScope, inExport, depth + 1, nextCatchParams);
      }
      if (node.body) {
        collectHoistedVars(node.body, varScope, inExport, depth + 1, nextCatchParams);
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        collectHoistedVars(node.declaration, varScope, true, depth + 1, catchParams);
      }
      return;
    }

    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const decl of node.declarations ?? []) {
        if (!isNode(decl)) continue;
        // Annex B.3.5 binds a `var` matching an enclosing `catch` parameter to
        // the catch binding rather than the hoisted outer var, so never promote it.
        if (
          !inExport &&
          decl.id?.type === 'Identifier' &&
          !catchParams?.has(decl.id.name) &&
          isEligibleSyncCandidate(decl.init)
        ) {
          declareBinding(varScope, decl.id.name, makeCandidate(decl.init), false);
        } else {
          forEachPatternName(decl.id, (name) => declareBinding(varScope, name, null, inExport));
        }
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) collectHoistedVars(item, varScope, inExport, depth + 1, catchParams);
        }
      } else if (isNode(value)) {
        collectHoistedVars(value, varScope, inExport, depth + 1, catchParams);
      }
    }
  };

  const registerStatementListDeclarations = (
    statements: AcornNode[],
    scope: Scope,
    allowFunctionCandidates: boolean
  ): void => {
    for (const stmt of statements) {
      if (!isNode(stmt)) continue;
      switch (stmt.type) {
        case 'FunctionDeclaration': {
          const name = stmt.id?.name;
          if (!name) break;
          if (allowFunctionCandidates && isEligibleSyncCandidate(stmt)) {
            declareBinding(scope, name, makeCandidate(stmt), false);
          } else {
            declareBinding(scope, name, null, false);
            if (!allowFunctionCandidates) {
              // Sloppy-mode Annex B can hoist block-level FunctionDeclarations
              // to the enclosing var scope and overwrite an outer candidate.
              declareBinding(nearestVarScope(scope), name, null, false);
            }
          }
          break;
        }
        case 'ClassDeclaration': {
          const name = stmt.id?.name;
          if (name) declareBinding(scope, name, null, false);
          break;
        }
        case 'VariableDeclaration': {
          if (stmt.kind === 'var') break;
          for (const decl of stmt.declarations ?? []) {
            if (!isNode(decl)) continue;
            if (decl.id?.type === 'Identifier' && isEligibleSyncCandidate(decl.init)) {
              declareBinding(scope, decl.id.name, makeCandidate(decl.init), false);
            } else {
              forEachPatternName(decl.id, (name) => declareBinding(scope, name, null, false));
            }
          }
          break;
        }
        case 'ImportDeclaration': {
          for (const spec of stmt.specifiers ?? []) {
            if (spec?.local?.name) declareBinding(scope, spec.local.name, null, false);
          }
          break;
        }
        case 'ExportNamedDeclaration': {
          const decl = stmt.declaration;
          if (!isNode(decl)) break;
          if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
            if (decl.id?.name) declareBinding(scope, decl.id.name, null, true);
          } else if (decl.type === 'VariableDeclaration' && decl.kind !== 'var') {
            for (const item of decl.declarations ?? []) {
              forEachPatternName(item?.id, (name) => declareBinding(scope, name, null, true));
            }
          }
          break;
        }
        case 'ExportDefaultDeclaration': {
          const decl = stmt.declaration;
          if (
            isNode(decl) &&
            (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
            decl.id?.name
          ) {
            declareBinding(scope, decl.id.name, null, true);
          }
          break;
        }
      }
    }
  };

  // Pass 1: build lexical scope tree and register all bindings & candidates.
  const programScope = createScope(null, 'program');
  nodeScope.set(ast, programScope);
  if (Array.isArray(ast.body)) {
    for (const stmt of ast.body) {
      collectHoistedVars(stmt, programScope, false, 1);
    }
    registerStatementListDeclarations(ast.body, programScope, true);
  }

  const buildScopes = (node: AcornNode, scope: Scope, depth: number, isDirectFnBody = false): void => {
    if (!isNode(node)) return;
    if (depth > MAX_NESTING) {
      truncated = true;
      return;
    }

    if (isFunction(node)) {
      let parentScope = scope;
      if (node.type === 'FunctionExpression' && node.id?.name) {
        const nameScope = createScope(scope, 'block');
        fnNameScope.set(node, nameScope);
        declareBinding(nameScope, node.id.name, candidateByNode.get(node) ?? null, false);
        parentScope = nameScope;
      }

      const paramScope = createScope(parentScope, 'block');
      fnParamScope.set(node, paramScope);
      for (const param of node.params ?? []) {
        forEachPatternName(param, (name) => declareBinding(paramScope, name, null, false));
      }

      const bodyScope = createScope(paramScope, 'function');
      fnBodyScope.set(node, bodyScope);
      if (node.body?.type === 'BlockStatement') {
        for (const stmt of node.body.body ?? []) {
          collectHoistedVars(stmt, bodyScope, false, depth + 2);
        }
        registerStatementListDeclarations(node.body.body ?? [], bodyScope, true);
        for (const [name, bodyBinding] of bodyScope.bindings) {
          const paramBinding = paramScope.bindings.get(name);
          if (paramBinding) {
            invalidateBinding(bodyBinding);
            invalidateBinding(paramBinding);
          }
        }
      }

      for (const param of node.params ?? []) {
        buildScopes(param, paramScope, depth + 1);
      }
      if (node.body) {
        buildScopes(node.body, bodyScope, depth + 1, node.body.type === 'BlockStatement');
      }
      return;
    }

    if (node.type === 'BlockStatement' && !isDirectFnBody) {
      const blockScope = createScope(scope, 'block');
      nodeScope.set(node, blockScope);
      registerStatementListDeclarations(node.body ?? [], blockScope, false);
      for (const stmt of node.body ?? []) {
        buildScopes(stmt, blockScope, depth + 1);
      }
      return;
    }

    if (node.type === 'StaticBlock') {
      const staticScope = createScope(scope, 'function');
      nodeScope.set(node, staticScope);
      for (const stmt of node.body ?? []) {
        collectHoistedVars(stmt, staticScope, false, depth + 1);
      }
      registerStatementListDeclarations(node.body ?? [], staticScope, false);
      for (const stmt of node.body ?? []) {
        buildScopes(stmt, staticScope, depth + 1);
      }
      return;
    }

    if (node.type === 'SwitchStatement') {
      if (node.discriminant) buildScopes(node.discriminant, scope, depth + 1);
      const swScope = createScope(scope, 'block');
      nodeScope.set(node, swScope);
      for (const switchCase of node.cases ?? []) {
        if (!isNode(switchCase)) continue;
        if (depth + 1 > MAX_NESTING) {
          truncated = true;
          return;
        }
        registerStatementListDeclarations(switchCase.consequent ?? [], swScope, false);
      }
      for (const switchCase of node.cases ?? []) {
        if (!isNode(switchCase)) continue;
        if (switchCase.test) buildScopes(switchCase.test, swScope, depth + 2);
        for (const stmt of switchCase.consequent ?? []) {
          buildScopes(stmt, swScope, depth + 2);
        }
      }
      return;
    }

    if (node.type === 'ForStatement') {
      const forScope = createScope(scope, 'block');
      nodeScope.set(node, forScope);
      if (node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') {
        for (const decl of node.init.declarations ?? []) {
          forEachPatternName(decl?.id, (name) => declareBinding(forScope, name, null, false));
        }
      }
      if (node.init) buildScopes(node.init, forScope, depth + 1);
      if (node.test) buildScopes(node.test, forScope, depth + 1);
      if (node.update) buildScopes(node.update, forScope, depth + 1);
      if (node.body) buildScopes(node.body, forScope, depth + 1);
      return;
    }

    if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const forScope = createScope(scope, 'block');
      nodeScope.set(node, forScope);
      if (node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') {
        for (const decl of node.left.declarations ?? []) {
          forEachPatternName(decl?.id, (name) => declareBinding(forScope, name, null, false));
        }
      }
      if (node.left) buildScopes(node.left, forScope, depth + 1);
      if (node.right) buildScopes(node.right, forScope, depth + 1);
      if (node.body) buildScopes(node.body, forScope, depth + 1);
      return;
    }

    if (node.type === 'CatchClause') {
      const catchScope = createScope(scope, 'block');
      nodeScope.set(node, catchScope);
      if (node.param) {
        forEachPatternName(node.param, (name) => declareBinding(catchScope, name, null, false));
        buildScopes(node.param, catchScope, depth + 1);
      }
      if (node.body) buildScopes(node.body, catchScope, depth + 1);
      return;
    }

    if (node.type === 'ClassExpression' && node.id?.name) {
      const classScope = createScope(scope, 'block');
      nodeScope.set(node, classScope);
      declareBinding(classScope, node.id.name, null, false);
      if (node.superClass) buildScopes(node.superClass, classScope, depth + 1);
      if (node.body) buildScopes(node.body, classScope, depth + 1);
      return;
    }

    // Unbraced FunctionDeclaration (e.g. `if (cond) function f() {}`) must not
    // escape Annex B handling either.
    if (
      (node.type === 'IfStatement' ||
        node.type === 'LabeledStatement' ||
        node.type === 'WhileStatement' ||
        node.type === 'DoWhileStatement' ||
        node.type === 'WithStatement')
    ) {
      for (const childKey of ['consequent', 'alternate', 'body'] as const) {
        const child = node[childKey];
        if (isNode(child) && child.type === 'FunctionDeclaration' && child.id?.name) {
          declareBinding(scope, child.id.name, null, false);
          declareBinding(nearestVarScope(scope), child.id.name, null, false);
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) buildScopes(item, scope, depth + 1);
        }
      } else if (isNode(value)) {
        buildScopes(value, scope, depth + 1);
      }
    }
  };

  for (const stmt of ast.body ?? []) {
    buildScopes(stmt, programScope, 1);
  }
  if (truncated) {
    return { nodes: new WeakSet<AcornNode>(), awaitedCalls: new WeakSet<AcornNode>() };
  }

  // Pass 2: classify references, mutations, exports, and call sites.
  const poisonAncestors = (scope: Scope): void => {
    let current: Scope | null = scope;
    while (current) {
      current.poisoned = true;
      current = current.parent;
    }
  };

  const visitPattern = (
    pattern: AcornNode,
    scope: Scope,
    awaitContext: AwaitContext,
    argsOwner: ArgumentsOwner | null,
    markReassigned: boolean,
    depth: number
  ): void => {
    if (!isNode(pattern)) return;
    if (depth > MAX_NESTING) {
      truncated = true;
      return;
    }
    switch (pattern.type) {
      case 'Identifier': {
        if (markReassigned && typeof pattern.name === 'string') {
          const binding = resolveBinding(scope, pattern.name);
          if (binding) binding.reassigned = true;
        }
        return;
      }
      case 'AssignmentPattern': {
        visitPattern(pattern.left, scope, awaitContext, argsOwner, markReassigned, depth + 1);
        visitExpr(pattern.right, pattern, scope, awaitContext, argsOwner, depth + 1);
        return;
      }
      case 'ObjectPattern': {
        for (const prop of pattern.properties ?? []) {
          if (!isNode(prop)) continue;
          if (depth + 1 > MAX_NESTING) {
            truncated = true;
            return;
          }
          if (prop.type === 'RestElement') {
            visitPattern(prop.argument, scope, awaitContext, argsOwner, markReassigned, depth + 2);
          } else {
            if (prop.computed && isNode(prop.key)) {
              visitExpr(prop.key, prop, scope, awaitContext, argsOwner, depth + 2);
            }
            visitPattern(prop.value, scope, awaitContext, argsOwner, markReassigned, depth + 2);
          }
        }
        return;
      }
      case 'ArrayPattern': {
        for (const element of pattern.elements ?? []) {
          if (isNode(element)) {
            visitPattern(element, scope, awaitContext, argsOwner, markReassigned, depth + 1);
          }
        }
        return;
      }
      case 'RestElement': {
        visitPattern(pattern.argument, scope, awaitContext, argsOwner, markReassigned, depth + 1);
        return;
      }
      case 'MemberExpression': {
        visitExpr(pattern, null, scope, awaitContext, argsOwner, depth + 1);
        return;
      }
    }
  };

  const visitExpr = (
    node: AcornNode,
    parent: AcornNode | null,
    scope: Scope,
    awaitContext: AwaitContext,
    argsOwner: ArgumentsOwner | null,
    depth: number,
    isDirectFnBody = false
  ): void => {
    if (!isNode(node)) return;
    if (depth > MAX_NESTING) {
      truncated = true;
      return;
    }

    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'MetaProperty':
      case 'PrivateIdentifier':
      case 'BreakStatement':
      case 'ContinueStatement':
        return;

      case 'Identifier': {
        if (node.name === 'arguments' && argsOwner && !isArgumentsShadowed(scope, argsOwner.stopScope)) {
          if (!isSafeArgumentsAccess(node, parent)) {
            argsOwner.candidate.unsafe = true;
          }
          return;
        }
        const binding = resolveBinding(scope, node.name);
        if (!binding?.candidate) return;
        const isSafeDirectCall =
          parent?.type === 'CallExpression' &&
          parent.callee === node &&
          parent.optional !== true &&
          awaitContext !== 'non-awaitable';
        if (isSafeDirectCall) {
          binding.candidate.calls.push({ callNode: parent, caller: awaitContext });
        } else {
          binding.candidate.unsafe = true;
        }
        return;
      }

      case 'CallExpression': {
        if (node.callee?.type === 'Identifier' && node.callee.name === 'eval') {
          poisonAncestors(scope);
        }
        visitExpr(node.callee, node, scope, awaitContext, argsOwner, depth + 1);
        for (const arg of node.arguments ?? []) {
          visitExpr(arg, node, scope, awaitContext, argsOwner, depth + 1);
        }
        return;
      }

      case 'MemberExpression': {
        visitExpr(node.object, node, scope, awaitContext, argsOwner, depth + 1);
        if (node.computed) {
          visitExpr(node.property, node, scope, awaitContext, argsOwner, depth + 1);
        }
        return;
      }

      case 'Property': {
        if (node.computed) {
          visitExpr(node.key, node, scope, awaitContext, argsOwner, depth + 1);
        }
        visitExpr(node.value, node, scope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'MethodDefinition': {
        if (node.computed) {
          visitExpr(node.key, node, scope, awaitContext, argsOwner, depth + 1);
        }
        visitExpr(node.value, node, scope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'PropertyDefinition': {
        if (node.computed) {
          visitExpr(node.key, node, scope, awaitContext, argsOwner, depth + 1);
        }
        if (node.value) {
          visitExpr(node.value, node, scope, 'non-awaitable', null, depth + 1);
        }
        return;
      }

      case 'StaticBlock': {
        const sScope = nodeScope.get(node) ?? scope;
        for (const stmt of node.body ?? []) {
          visitExpr(stmt, node, sScope, 'non-awaitable', null, depth + 1);
        }
        return;
      }

      case 'LabeledStatement': {
        visitExpr(node.body, node, scope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'ExportNamedDeclaration': {
        if (node.source) return;
        if (node.declaration) {
          visitExpr(node.declaration, node, scope, awaitContext, argsOwner, depth + 1);
          return;
        }
        for (const spec of node.specifiers ?? []) {
          const localName = spec?.local?.name;
          if (typeof localName === 'string') {
            const binding = resolveBinding(scope, localName);
            if (binding) binding.exported = true;
          }
        }
        return;
      }

      case 'ExportDefaultDeclaration': {
        if (node.declaration?.type === 'Identifier') {
          const binding = resolveBinding(scope, node.declaration.name);
          if (binding) binding.exported = true;
        }
        visitExpr(node.declaration, node, scope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'VariableDeclarator': {
        visitPattern(node.id, scope, awaitContext, argsOwner, false, depth + 1);
        if (node.init) {
          visitExpr(node.init, node, scope, awaitContext, argsOwner, depth + 1);
        }
        return;
      }

      case 'AssignmentExpression': {
        visitPattern(node.left, scope, awaitContext, argsOwner, true, depth + 1);
        visitExpr(node.right, node, scope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'UpdateExpression': {
        visitPattern(node.argument, scope, awaitContext, argsOwner, true, depth + 1);
        return;
      }

      case 'ForStatement': {
        const forScope = nodeScope.get(node) ?? scope;
        if (node.init) visitExpr(node.init, node, forScope, awaitContext, argsOwner, depth + 1);
        if (node.test) visitExpr(node.test, node, forScope, awaitContext, argsOwner, depth + 1);
        if (node.update) visitExpr(node.update, node, forScope, awaitContext, argsOwner, depth + 1);
        if (node.body) visitExpr(node.body, node, forScope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'ForInStatement':
      case 'ForOfStatement': {
        const forScope = nodeScope.get(node) ?? scope;
        if (node.left?.type === 'VariableDeclaration') {
          visitExpr(node.left, node, forScope, awaitContext, argsOwner, depth + 1);
        } else {
          visitPattern(node.left, forScope, awaitContext, argsOwner, true, depth + 1);
        }
        if (node.right) visitExpr(node.right, node, forScope, awaitContext, argsOwner, depth + 1);
        if (node.body) visitExpr(node.body, node, forScope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'CatchClause': {
        const catchScope = nodeScope.get(node) ?? scope;
        if (node.param) {
          visitPattern(node.param, catchScope, awaitContext, argsOwner, false, depth + 1);
        }
        if (node.body) visitExpr(node.body, node, catchScope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'SwitchStatement': {
        if (node.discriminant) visitExpr(node.discriminant, node, scope, awaitContext, argsOwner, depth + 1);
        const swScope = nodeScope.get(node) ?? scope;
        for (const switchCase of node.cases ?? []) {
          if (!isNode(switchCase)) continue;
          if (depth + 1 > MAX_NESTING) {
            truncated = true;
            return;
          }
          if (switchCase.test) visitExpr(switchCase.test, switchCase, swScope, awaitContext, argsOwner, depth + 2);
          for (const stmt of switchCase.consequent ?? []) {
            visitExpr(stmt, switchCase, swScope, awaitContext, argsOwner, depth + 2);
          }
        }
        return;
      }

      case 'BlockStatement': {
        const bScope = isDirectFnBody ? scope : (nodeScope.get(node) ?? scope);
        for (const stmt of node.body ?? []) {
          visitExpr(stmt, node, bScope, awaitContext, argsOwner, depth + 1);
        }
        return;
      }

      case 'ClassDeclaration':
      case 'ClassExpression': {
        const cScope = nodeScope.get(node) ?? scope;
        if (node.superClass) visitExpr(node.superClass, node, cScope, awaitContext, argsOwner, depth + 1);
        if (node.body) visitExpr(node.body, node, cScope, awaitContext, argsOwner, depth + 1);
        return;
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const pScope = fnParamScope.get(node) ?? fnNameScope.get(node) ?? scope;
        const bScope = fnBodyScope.get(node) ?? pScope;
        const fnCandidate = candidateByNode.get(node) ?? null;
        const nextArgsOwner: ArgumentsOwner | null =
          node.type === 'ArrowFunctionExpression'
            ? argsOwner
            : fnCandidate
              ? { candidate: fnCandidate, stopScope: pScope.parent }
              : null;
        for (const param of node.params ?? []) {
          visitPattern(param, pScope, 'non-awaitable', nextArgsOwner, false, depth + 1);
        }
        const bodyAwaitContext: AwaitContext =
          node.generator === true
            ? 'non-awaitable'
            : node.async === true
              ? 'awaitable'
              : (fnCandidate ?? 'non-awaitable');
        if (node.body) {
          visitExpr(
            node.body,
            node,
            bScope,
            bodyAwaitContext,
            nextArgsOwner,
            depth + 1,
            node.body.type === 'BlockStatement'
          );
        }
        return;
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) visitExpr(item, node, scope, awaitContext, argsOwner, depth + 1);
        }
      } else if (isNode(value)) {
        visitExpr(value, node, scope, awaitContext, argsOwner, depth + 1);
      }
    }
  };

  for (const stmt of ast.body ?? []) {
    visitExpr(stmt, ast, programScope, 'awaitable', null, 1);
  }
  if (truncated) {
    return { nodes: new WeakSet<AcornNode>(), awaitedCalls: new WeakSet<AcornNode>() };
  }

  // Pass 3: fixed-point demotion across caller chains.
  const promoted = new Set<CandidateInfo>();
  for (const cand of candidates) {
    if (cand.unsafe || cand.bindings.size === 0) continue;
    let eligible = true;
    for (const binding of cand.bindings) {
      if (
        binding.reassigned ||
        binding.exported ||
        binding.declarations !== 1 ||
        binding.scope.poisoned
      ) {
        eligible = false;
        break;
      }
    }
    if (eligible) promoted.add(cand);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const cand of [...promoted]) {
      for (const call of cand.calls) {
        if (call.caller !== 'awaitable' && !promoted.has(call.caller)) {
          promoted.delete(cand);
          changed = true;
          break;
        }
      }
    }
  }

  const nodes = new WeakSet<AcornNode>();
  const awaitedCalls = new WeakSet<AcornNode>();
  for (const cand of promoted) {
    nodes.add(cand.node);
    for (const call of cand.calls) {
      awaitedCalls.add(call.callNode);
    }
  }

  return { nodes, awaitedCalls };
}
