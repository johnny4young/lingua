import { parse } from 'acorn';
import { forEachPatternName, isNode, type AcornNode } from '../runtime/instrumentAst';

function asNode(value: unknown): AcornNode | null {
  return isNode(value) ? value : null;
}

/**
 * Collect top-level bindings that still exist when the scratchpad body
 * reaches its final statement. The JS worker runs user code inside an
 * AsyncFunction, so lexical bindings are function locals rather than
 * globalThis properties; the variable inspector has to capture them
 * before that function returns.
 */
export function collectTopLevelScopeNames(code: string): string[] {
  let ast: { body?: unknown };
  try {
    ast = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    }) as { body?: unknown };
  } catch {
    return [];
  }

  const body = Array.isArray(ast.body) ? ast.body : [];
  const names = new Set<string>();

  for (const statement of body) {
    const node = asNode(statement);
    if (!node) continue;

    if (node.type === 'VariableDeclaration') {
      const declarations = Array.isArray(node.declarations)
        ? node.declarations
        : [];
      for (const declaration of declarations) {
        const decl = asNode(declaration);
        if (!decl) continue;
        forEachPatternName(decl.id, (name) => names.add(name));
      }
      continue;
    }

    if (
      (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') &&
      asNode(node.id)?.type === 'Identifier'
    ) {
      const id = asNode(node.id);
      if (typeof id?.name === 'string') names.add(id.name);
    }
  }

  return [...names].sort();
}

export function appendScopeCapture(
  code: string,
  names: readonly string[]
): string {
  if (names.length === 0) return code;

  const getters = names
    .map((name) => `${JSON.stringify(name)}: () => ${name}`)
    .join(',\n');

  return `${code}\n;await __lingua_capture_scope({\n${getters}\n});`;
}
