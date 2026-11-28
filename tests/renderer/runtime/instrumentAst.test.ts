import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';
import { forEachPatternName, MAX_NESTING } from '../../../src/renderer/runtime/instrumentAst';

/* eslint-disable @typescript-eslint/no-explicit-any */
function firstStatement(code: string): any {
  return (parse(code, { ecmaVersion: 'latest' }) as any).body[0];
}

function names(pattern: unknown, memberObjects = false): string[] {
  const out: string[] = [];
  forEachPatternName(pattern, name => out.push(name), { memberObjects });
  return out;
}

describe('forEachPatternName', () => {
  it('walks renamed, nested, defaulted, rest and holed destructuring in source order', () => {
    const decl = firstStatement('const { a: x, b: [, y = 1, ...ys], c = 2, ...rest } = obj;').declarations[0];
    expect(names(decl.id)).toEqual(['x', 'y', 'ys', 'c', 'rest']);
  });

  it('yields the base of a member target only when assignments ask for it', () => {
    const left = firstStatement('[a.b, { k: c.d }, e] = list;').expression.left;
    expect(names(left)).toEqual(['e']);
    expect(names(left, true)).toEqual(['a', 'c', 'e']);
  });

  it('ignores non-nodes and stops past the nesting cap', () => {
    expect(names(null)).toEqual([]);
    expect(names({})).toEqual([]);
    let deep: unknown = { type: 'Identifier', name: 'deep' };
    for (let depth = 0; depth <= MAX_NESTING + 1; depth += 1) deep = { type: 'ArrayPattern', elements: [deep] };
    expect(names(deep)).toEqual([]);
  });
});
