/* eslint-disable @typescript-eslint/no-explicit-any */
/** Acorn helpers the instrumenters, scope capture and the notebook session share. */
export type AcornNode = any;

export const MAX_NESTING = 400;

export const HOISTED = new Set([
  'FunctionDeclaration',
  'ClassDeclaration',
  'ImportDeclaration',
  'ExportAllDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'EmptyStatement',
]);

export function isNode(value: unknown): value is AcornNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

export function isFunction(node: AcornNode): boolean {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
}

/** Loop protection's counter and guard statements, and directives, are not the user's steps. */
export function isInjected(stmt: AcornNode): boolean {
  if (stmt.type === 'VariableDeclaration') {
    return stmt.declarations.every((decl: AcornNode) => /^__lp\d+$/.test(decl.id?.name ?? ''));
  }
  if (stmt.type === 'IfStatement') {
    const left = stmt.test?.left;
    return left?.type === 'UpdateExpression' && /^__lp\d+$/.test(left.argument?.name ?? '');
  }
  return stmt.type === 'ExpressionStatement' && typeof stmt.directive === 'string';
}

export function statementList(node: AcornNode): AcornNode[] | null {
  if (node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock') return node.body;
  if (node.type === 'SwitchCase') return node.consequent;
  return null;
}

/**
 * Calls `add` for every name a binding pattern declares, through object and
 * array destructuring, defaults and rest. `memberObjects` also yields the base
 * of a member target (`a` in `[a.b] = x`), which only assignments have.
 */
export function forEachPatternName(
  pattern: unknown,
  add: (name: string) => void,
  { memberObjects = false }: { memberObjects?: boolean } = {}
): void {
  walkPattern(pattern, add, memberObjects, 0);
}

function walkPattern(pattern: unknown, add: (name: string) => void, memberObjects: boolean, nesting: number): void {
  if (!isNode(pattern) || nesting > MAX_NESTING) return;
  const depth = nesting + 1;
  switch (pattern.type) {
    case 'Identifier':
      if (typeof pattern.name === 'string') add(pattern.name);
      return;
    case 'MemberExpression':
      if (memberObjects) walkPattern(pattern.object, add, memberObjects, depth);
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties ?? []) {
        walkPattern(prop?.type === 'RestElement' ? prop.argument : prop?.value, add, memberObjects, depth);
      }
      return;
    case 'ArrayPattern':
      for (const element of pattern.elements ?? []) walkPattern(element, add, memberObjects, depth);
      return;
    case 'AssignmentPattern':
      walkPattern(pattern.left, add, memberObjects, depth);
      return;
    case 'RestElement':
      walkPattern(pattern.argument, add, memberObjects, depth);
      return;
  }
}

/** Calls `visit` on each child node with its key; stops early when it returns true. */
export function someChild(node: AcornNode, visit: (child: AcornNode, key: string) => boolean | void): boolean {
  for (const key in node) {
    if (key === 'loc' || key === '__parent') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child) && visit(child, key)) return true;
    } else if (isNode(value) && visit(value, key)) {
      return true;
    }
  }
  return false;
}
