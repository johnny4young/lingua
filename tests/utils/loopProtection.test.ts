import { describe, it, expect } from 'vitest';
import {
  injectJSLoopProtection,
  injectPythonLoopProtection,
  injectPythonLoopProtectionWithLineMap,
  DEFAULT_MAX_ITERATIONS,
} from '@/utils/loopProtection';

describe('JS loop protection', () => {
  it('injects counter before while loop and guard inside', () => {
    const code = 'while (true) {\n  console.log("hi");\n}';
    const result = injectJSLoopProtection(code, 100);
    expect(result).toContain('var __lp0=0;');
    expect(result).toContain('++__lp0>100');
    expect(result).toContain('while (true) {');
  });

  it('injects counter before for loop', () => {
    const code = 'for (let i = 0; ; i++) {\n  doStuff();\n}';
    const result = injectJSLoopProtection(code, 5000);
    expect(result).toContain('var __lp0=0;');
    expect(result).toContain('++__lp0>5000');
  });

  it('injects counter for do-while loop', () => {
    const code = 'do {\n  x++;\n} while (x < 10);';
    const result = injectJSLoopProtection(code, 100);
    expect(result).toContain('var __lp0=0;');
    expect(result).toContain('++__lp0>100');
  });

  it('handles nested loops with unique counters', () => {
    const code = 'for (let i = 0; ; i++) {\n  while (true) {\n    break;\n  }\n}';
    const result = injectJSLoopProtection(code, 100);
    expect(result).toContain('__lp0');
    expect(result).toContain('__lp1');
  });

  it('does not modify code without loops', () => {
    const code = 'const x = 1;\nconsole.log(x);';
    expect(injectJSLoopProtection(code)).toBe(code);
  });

  it('uses default max iterations', () => {
    const code = 'while (true) {\n  x++;\n}';
    const result = injectJSLoopProtection(code);
    expect(result).toContain(`>${DEFAULT_MAX_ITERATIONS}`);
  });

  it('includes line number in error message', () => {
    const code = 'const x = 1;\nwhile (true) {\n  x++;\n}';
    const result = injectJSLoopProtection(code, 100);
    expect(result).toContain('line 2');
  });

  it('preserves JS line count so inline results stay aligned', () => {
    const code = [
      'for (const item of items) {',
      '  console.log(item);',
      '}',
      'value',
    ].join('\n');

    const result = injectJSLoopProtection(code, 100);

    expect(result.split('\n')).toHaveLength(code.split('\n').length);
    expect(result.split('\n')[3]).toBe('value');
  });

  it('still guards sloppy-mode code that only parses as a script', () => {
    for (const code of [
      'with (obj) { while (true) {} }',
      'var n = 010;\nwhile (true) {}',
      'var interface = 1;\nfor (;;) {}',
    ]) {
      const result = injectJSLoopProtection(code, 100);
      expect(result, code).toContain('++__lp0>100');
      expect(() => new Function(result), code).not.toThrow();
    }
  });
});

describe('Python loop protection', () => {
  it('leaves loop-shaped lines inside a docstring alone', () => {
    const code = ['doc = """', 'for each item:', '    do the thing', '"""', 'for i in range(3):', '    print(i)'].join('\n');
    const result = injectPythonLoopProtection(code, 100);
    // The string keeps its text; only the real loop gets a counter.
    expect(result).toContain('doc = """\nfor each item:\n    do the thing\n"""');
    expect(result.match(/__lp\d+ = 0/g)).toEqual(['__lp0 = 0']);
  });

  it('still guards loops after a single-line triple-quoted string containing #', () => {
    const code = ['banner = """a # b"""', 'while True:', '    pass'].join('\n');
    const result = injectPythonLoopProtection(code, 100);
    expect(result).toContain('__lp0 = 0');
    expect(result).toContain('if __lp0 > 100: raise RuntimeError');
  });

  it('injects counter before while loop and guard inside', () => {
    const code = 'while True:\n    print("hi")';
    const result = injectPythonLoopProtection(code, 100);
    expect(result).toContain('__lp0 = 0');
    expect(result).toContain('__lp0 += 1');
    expect(result).toContain('if __lp0 > 100: raise RuntimeError');
  });

  it('injects counter for for loop', () => {
    const code = 'for i in range(999999999):\n    pass';
    const result = injectPythonLoopProtection(code, 5000);
    expect(result).toContain('__lp0 = 0');
    expect(result).toContain('__lp0 += 1');
    expect(result).toContain('if __lp0 > 5000');
  });

  it('handles nested loops with unique counters', () => {
    const code = 'for i in range(10):\n    while True:\n        break';
    const result = injectPythonLoopProtection(code, 100);
    expect(result).toContain('__lp0');
    expect(result).toContain('__lp1');
  });

  it('preserves indentation for nested loops', () => {
    const code = 'for i in range(10):\n    while True:\n        break';
    const result = injectPythonLoopProtection(code, 100);
    // The inner while loop should have its counter at the same indent level
    const lines = result.split('\n');
    const innerCounter = lines.find((l) => l.includes('__lp1 = 0'));
    expect(innerCounter).toBeDefined();
    expect(innerCounter!.startsWith('    ')).toBe(true);
  });

  it('does not modify code without loops', () => {
    const code = 'x = 1\nprint(x)';
    expect(injectPythonLoopProtection(code)).toBe(code);
  });

  it('includes line number in error message', () => {
    const code = 'x = 1\nwhile True:\n    x += 1';
    const result = injectPythonLoopProtection(code, 100);
    expect(result).toContain('line 2');
  });

  it('maps generated lines back to the original source after injected guards', () => {
    const code = [
      'for item in range(1):',
      '    pass',
      'print("after")',
    ].join('\n');

    const result = injectPythonLoopProtectionWithLineMap(code, 100);

    expect(result.code.split('\n')[5]).toBe('print("after")');
    expect(result.sourceLineMap[6]).toBe(3);
  });

  it('matches 2-space and tab indentation and supports async for and trailing comments in Python', () => {
    const twoSpace = 'for i in range(5): # count\n  total += i\n';
    const twoSpaceOut = injectPythonLoopProtection(twoSpace, 10);
    expect(twoSpaceOut).toContain('\n  __lp0 += 1\n  if __lp0 > 10:');
    expect(twoSpaceOut).not.toContain('\n    __lp0 += 1');

    const tabbed = 'async for item in stream():\n\tprocess(item)\n';
    const tabbedOut = injectPythonLoopProtection(tabbed, 10);
    expect(tabbedOut).toContain('\n\t__lp0 += 1\n\tif __lp0 > 10:');
  });

  it('handles brace-less, Allman, labeled, trailing-comment, and if-parented JS loops via AST', () => {
    const braceless = injectJSLoopProtection('let x = 0;\nfor (let i = 0; i < 10; i++) x++;', 3);
    expect(() => new Function(braceless)()).toThrow(/Loop exceeded 3 iterations \(line 2\)/);

    const ifParented = injectJSLoopProtection('let x = 0;\nif (false)\n  for (let i = 0; i < 10; i++) x++;\nreturn x;', 3);
    expect(new Function(ifParented)()).toBe(0);

    const allman = injectJSLoopProtection('let i = 0;\nwhile (i < 10) // comment\n{\n  i++;\n}', 4);
    expect(() => new Function(allman)()).toThrow(/Loop exceeded 4 iterations \(line 2\)/);

    const labeled = injectJSLoopProtection('let s = 0;\nouter: for (let i = 0; i < 10; i++) { s += i; if (i === 2) break outer; }\nreturn s;', 5);
    expect(new Function(labeled)()).toBe(3);

    const singleLineDo = injectJSLoopProtection('let i = 0; do { i++; } while (i < 10);', 3);
    expect(() => new Function(singleLineDo)()).toThrow(/Loop exceeded 3 iterations \(line 1\)/);
  });
});
