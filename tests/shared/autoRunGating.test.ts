/**
 * auto-run gating heuristics.
 *
 * Coverage:
 *
 *   - `empty` reason for whitespace-only / empty buffers.
 *   - `ok` reason for non-JS/TS languages (Python / Go / Rust /
 *     JSON stay opaque this change).
 *   - JS / TS `incomplete` cases: unbalanced brackets, open quotes,
 *     open template placeholders, trailing operators, trailing
 *     keywords, mid-block-comment.
 *   - JS / TS `ok` cases: short complete expressions, function
 *     declarations, top-level await, trailing comment after a
 *     complete statement.
 *   - Comment-only buffers stay `ok` (nothing to gate against —
 *     execution is a no-op so let it through).
 *   - Edge: `1 + 1` reads complete because the LAST token is `1`,
 *     not the trailing-operator `+`.
 *   - Edge: nested template `` `${ `b${1}` }` `` balances and reads
 *     complete.
 */

import { describe, it, expect } from 'vitest';
import { isLikelyComplete, stripJsCommentsAndStrings } from '#src/shared/autoRunGating';

describe('isLikelyComplete — language gating', () => {
  it('returns ok for non-JS/TS languages even on incomplete-looking buffers', () => {
    expect(isLikelyComplete('python', 'def f(')).toEqual({
      ready: true,
      reason: 'ok',
    });
    expect(isLikelyComplete('go', 'func main() {')).toEqual({
      ready: true,
      reason: 'ok',
    });
    expect(isLikelyComplete('rust', 'fn main() {')).toEqual({
      ready: true,
      reason: 'ok',
    });
    expect(isLikelyComplete('json', '{ "key":')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('returns ok for unknown / future languages — fail-open by design', () => {
    expect(isLikelyComplete('elixir', 'def x do')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });
});

describe('isLikelyComplete — empty buffers', () => {
  it('reports reason="empty" for an empty string', () => {
    expect(isLikelyComplete('javascript', '')).toEqual({
      ready: false,
      reason: 'empty',
    });
  });

  it('reports reason="empty" for whitespace-only buffers', () => {
    expect(isLikelyComplete('typescript', '   \n\n\t')).toEqual({
      ready: false,
      reason: 'empty',
    });
  });
});

describe('isLikelyComplete — JS/TS incomplete buffers', () => {
  const incompleteCases: Array<[string, string]> = [
    ['open paren', 'for (let i = 0; i < 3; i++'],
    ['open bracket', 'const arr = [1, 2,'],
    ['open brace', 'const obj = { a: 1,'],
    ['open single quote', "const greet = 'hello"],
    ['open single quote before newline', "const greet = 'hello\nconsole.log(greet)"],
    ['open double quote', 'const greet = "hello'],
    ['open double quote before newline', 'const greet = "hello\nconsole.log(greet)'],
    ['open template literal', 'const greet = `hello'],
    ['open template placeholder', 'const greet = `hello ${'],
    ['open block comment', 'const x = 1; /* TODO'],
    ['trailing plus', 'const x = 1 +'],
    ['trailing modulo', 'const x = 10 %'],
    ['trailing exponent', 'const x = 2 **'],
    ['trailing bitwise OR', 'const x = flag |'],
    ['trailing nullish assignment', 'value ??='],
    ['trailing equals', 'const x ='],
    ['trailing comma', 'const arr = [1, 2,]'.slice(0, -1)],
    ['trailing dot', 'foo.'],
    ['trailing logical AND', 'a &&'],
    ['trailing logical OR', 'a ||'],
    ['trailing question', 'cond ?'],
    ['trailing colon', 'cond ? a :'],
    ['trailing arrow', 'const f = () =>'],
    ['trailing const keyword', 'const'],
    ['trailing function keyword', 'function'],
    ['trailing return keyword', 'function f() { return'],
    ['trailing await keyword', 'await'],
    ['trailing async keyword', 'async'],
  ];

  for (const [label, source] of incompleteCases) {
    it(`flags incomplete: ${label}`, () => {
      expect(isLikelyComplete('javascript', source)).toEqual({
        ready: false,
        reason: 'incomplete',
      });
    });
  }

  it('also gates TypeScript with the same heuristic', () => {
    expect(isLikelyComplete('typescript', 'interface Foo {')).toEqual({
      ready: false,
      reason: 'incomplete',
    });
    expect(isLikelyComplete('typescript', 'type X = ')).toEqual({
      ready: false,
      reason: 'incomplete',
    });
  });
});

describe('isLikelyComplete — JS/TS complete buffers', () => {
  const completeCases: Array<[string, string]> = [
    ['simple assignment', 'const x = 1;'],
    ['simple expression', '1 + 1'],
    ['function declaration', 'function f() { return 1; }'],
    ['arrow with body', 'const f = (x) => x * 2;'],
    ['for loop', 'for (let i = 0; i < 3; i++) console.log(i);'],
    ['template literal balanced', 'const g = `hello ${name}`;'],
    [
      'nested template balanced',
      'const g = `outer ${`inner ${1}`} tail`;',
    ],
    ['line comment after expression', 'const x = 1; // TODO'],
    ['block comment after expression', 'const x = 1; /* note */'],
    ['interface declaration TS', 'interface Foo { bar: number; }'],
    [
      'console.log expression',
      "console.log('hello', { a: 1 }, [1, 2]);",
    ],
    [
      'string with embedded quote',
      "const greet = 'it\\'s ok';",
    ],
    [
      'multi-line function',
      'function add(a, b) {\n  return a + b;\n}',
    ],
    // Nested-brace template-placeholder regressions. The scanner
    // must keep its placeholder context open across inner `}`
    // tokens — first review pass found this exact bug.
    [
      'object literal inside template placeholder',
      'const g = `${{ a: 1 }}`;',
    ],
    [
      'JSON.stringify({...}) inside template placeholder',
      'const g = `result: ${JSON.stringify({ a: 1 })}`;',
    ],
    [
      'arrow returning an object inside template placeholder',
      'const g = `${items.map((x) => ({ id: x }))}`;',
    ],
  ];

  for (const [label, source] of completeCases) {
    it(`flags complete: ${label}`, () => {
      expect(isLikelyComplete('javascript', source)).toEqual({
        ready: true,
        reason: 'ok',
      });
    });
  }

  it('treats a comment-only buffer as ok (nothing to execute)', () => {
    expect(isLikelyComplete('javascript', '// just a note')).toEqual({
      ready: true,
      reason: 'ok',
    });
    expect(
      isLikelyComplete('javascript', '/* nothing here */')
    ).toEqual({ ready: true, reason: 'ok' });
  });
});

describe('isLikelyComplete — comment-stripping discipline', () => {
  it('does not let a trailing line comment poison the last-token sweep', () => {
    const code = 'const x = 1; // TODO: more later';
    expect(isLikelyComplete('javascript', code)).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does not let a trailing block comment poison the last-token sweep', () => {
    const code = 'const x = 1; /* a longer note */';
    expect(isLikelyComplete('javascript', code)).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('keeps an UNCLOSED block comment as incomplete', () => {
    const code = 'const x = 1; /* still typing';
    expect(isLikelyComplete('javascript', code)).toEqual({
      ready: false,
      reason: 'incomplete',
    });
  });
});

describe('isLikelyComplete — Monaco auto-pair defense', () => {
  // Modern editors auto-insert the matching close bracket when the
  // user types `(`, `[`, `{`. The user perceives `for (let i = ` but
  // the buffer carries `for (let i = )`. These cases lock the gate's
  // ability to catch that user-visible incompleteness.
  const autoPairCases: Array<[string, string]> = [
    ['auto-paired paren after =', 'for (let i = )'],
    ['auto-paired paren after arrow', 'items.map((x) => )'],
    ['auto-paired paren after ===', 'if (x === )'],
    ['auto-paired brace after :', 'const obj = { a: }'],
    ['trailing keyword before close-paren', 'function f() { return  )'],
  ];

  for (const [label, source] of autoPairCases) {
    it(`flags incomplete: ${label} — ${JSON.stringify(source)}`, () => {
      expect(isLikelyComplete('javascript', source)).toEqual({
        ready: false,
        reason: 'incomplete',
      });
    });
  }

  it('does NOT flag valid empty-body arrows: `() => {}`', () => {
    expect(isLikelyComplete('javascript', 'const f = () => {};')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT flag valid balanced groupings: `(a + b)`', () => {
    expect(isLikelyComplete('javascript', 'const x = (a + b);')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT flag valid balanced array: `[1, 2]`', () => {
    expect(isLikelyComplete('javascript', 'const x = [1, 2];')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT flag valid trailing commas before a close delimiter', () => {
    expect(
      isLikelyComplete(
        'typescript',
        [
          'sanitizeLogString(',
          '  value,',
          ');',
          'const pair = [1, 2,];',
          'const obj = { a: 1, };',
        ].join('\n')
      )
    ).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT pause a formatted sanitizer helper with regex literals and trailing commas', () => {
    const code = [
      "const REDACTED_LOG_VALUE = '[REDACTED]';",
      'function sanitizeLogString(value: string): string {',
      '  return value',
      '    .replace(',
      '      /([a-z]+:\\/\\/)([^:/\\s@]+):([^@\\s]+)@/gi,',
      '      `$1${REDACTED_LOG_VALUE}:${REDACTED_LOG_VALUE}@`,',
      '    )',
      '    .replace(',
      '      /("authorization"\\s*:\\s*")Bearer\\s+[^"]+(")/gi,',
      '      `$1Bearer ${REDACTED_LOG_VALUE}$2`,',
      '    );',
      '}',
      'const error1 = new Error("Test error from Lingua");',
      'console.log(sanitizeLogString("eee1"));',
      '"abc";',
    ].join('\n');

    expect(isLikelyComplete('typescript', code)).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT flag identifier whose suffix shadows a keyword: `piglet)`', () => {
    // `\b` word-boundary anchor must hold or `piglet)` would read as
    // trailing `let` keyword.
    expect(isLikelyComplete('javascript', 'const f = (piglet);')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });
});

describe('isLikelyComplete — false-positive defenses', () => {
  it('does NOT flag "1 + 1" as incomplete (last token is "1")', () => {
    expect(isLikelyComplete('javascript', '1 + 1')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does NOT flag identifiers that happen to start with a reserved word', () => {
    // `awaiting` is an identifier whose suffix matches `await` — the
    // gate must treat it as a bare identifier (ready), not as a
    // trailing `await` keyword.
    expect(isLikelyComplete('javascript', 'const x = awaiting')).toEqual({
      ready: true,
      reason: 'ok',
    });
    // Same for an identifier ending in `let` substring.
    expect(isLikelyComplete('javascript', 'const piglet')).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('keeps strings + operators inside string literals from polluting the gate', () => {
    expect(
      isLikelyComplete('javascript', "const s = 'a + b ='")
    ).toEqual({ ready: true, reason: 'ok' });
  });

  it('does not let auto-pair-looking closers inside strings trip the gate', () => {
    expect(
      isLikelyComplete('javascript', "const s = 'value = )';")
    ).toEqual({ ready: true, reason: 'ok' });
    expect(
      isLikelyComplete('javascript', 'const s = "arrow => )";')
    ).toEqual({ ready: true, reason: 'ok' });
  });

  it('does not let raw template text trip the auto-pair sweep', () => {
    expect(
      isLikelyComplete('javascript', 'const s = `template = ) and => )`;')
    ).toEqual({ ready: true, reason: 'ok' });
  });

  it('does not let a `}` inside a template-placeholder leak out', () => {
    const code = 'const g = `hi ${"}"}`;';
    expect(isLikelyComplete('javascript', code)).toEqual({
      ready: true,
      reason: 'ok',
    });
  });
});

describe('isLikelyComplete — browser-preview JSX opt-in', () => {
  it('allows multi-line JSX and apostrophes in JSX text when allowJsx is true', () => {
    const multilineJsx = '<div>\n  <span>Hi</span>\n</div>';
    expect(isLikelyComplete('typescript', multilineJsx, { allowJsx: true })).toEqual({
      ready: true,
      reason: 'ok',
    });

    const apostropheJsx = "render(<p>Don't panic</p>)";
    expect(isLikelyComplete('javascript', apostropheJsx, { allowJsx: true })).toEqual({
      ready: true,
      reason: 'ok',
    });

    const fragmentJsx = 'render(<><span>Hi</span></>)';
    expect(isLikelyComplete('typescript', fragmentJsx, { allowJsx: true })).toEqual({
      ready: true,
      reason: 'ok',
    });

    const jsxFileOpen = 'const App = () => <div';
    expect(
      isLikelyComplete('javascript', jsxFileOpen, { allowJsx: true, isJsxFile: true })
    ).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('keeps plain JS with HTML inside strings, templates, or comments gated even when allowJsx is true', () => {
    expect(
      isLikelyComplete('javascript', "const s = '<h1>x</h1>'; foo(", { allowJsx: true })
    ).toEqual({
      ready: false,
      reason: 'incomplete',
    });

    expect(
      isLikelyComplete('javascript', 'el.innerHTML = `<h1>x</h1>`; foo(', { allowJsx: true })
    ).toEqual({
      ready: false,
      reason: 'incomplete',
    });

    expect(
      isLikelyComplete('javascript', '// <div>\nconst x =', { allowJsx: true })
    ).toEqual({
      ready: false,
      reason: 'incomplete',
    });

    expect(isLikelyComplete('javascript', '   \n\t ', { allowJsx: true })).toEqual({
      ready: false,
      reason: 'empty',
    });
  });

  it('keeps default behavior unchanged when allowJsx is omitted or false', () => {
    expect(isLikelyComplete('javascript', "render(<p>Don't</p>)")).toEqual({
      ready: false,
      reason: 'incomplete',
    });
    expect(
      isLikelyComplete('javascript', "render(<p>Don't</p>)", { allowJsx: false })
    ).toEqual({
      ready: false,
      reason: 'incomplete',
    });
  });

  it('keeps comparisons, TS generics/casts, and unclosed quotes/comments/templates gated when allowJsx is true', () => {
    const gatedCases = [
      ['javascript', 'if (a <b) { const x ='],
      ['typescript', 'const fn = <T>(x: T) =>'],
      ['typescript', 'const s = (<string>x).'],
      ['javascript', 'render(<p>Hi</p>); const s = "open'],
      ['javascript', 'render(<div title="open'],
      ['javascript', 'render(<p>Hi</p>); /* open comment'],
      ['javascript', 'render(<p>Hi</p>); const s = `${x'],
    ] as const;

    for (const [language, code] of gatedCases) {
      expect(isLikelyComplete(language, code, { allowJsx: true })).toEqual({
        ready: false,
        reason: 'incomplete',
      });
    }

    // Even explicit .jsx/.tsx files stay gated on open quotes, block comments, and templates
    expect(
      isLikelyComplete('typescript', 'const s = "open', { allowJsx: true, isJsxFile: true })
    ).toEqual({ ready: false, reason: 'incomplete' });
    expect(
      isLikelyComplete('typescript', '/* open', { allowJsx: true, isJsxFile: true })
    ).toEqual({ ready: false, reason: 'incomplete' });
    expect(
      isLikelyComplete('typescript', 'const s = `${x', { allowJsx: true, isJsxFile: true })
    ).toEqual({ ready: false, reason: 'incomplete' });
  });

  it('allows quotes, slashes, and URLs in JSX text while keeping unclosed JS strings after } gated', () => {
    const validJsxCases = [
      "render(\n  <div>\n    Don't worry,\n    it's fine\n  </div>\n)",
      'render(<div>5" wide</div>)',
      'render(<div>/home\n</div>)',
      'render(<div>/home</div>)',
      'render(<div>https://example.com</div>)',
      "render(<Card header={<h1>It's ok</h1>}>Don't panic</Card>)",
    ];

    for (const code of validJsxCases) {
      expect(isLikelyComplete('javascript', code, { allowJsx: true })).toEqual({
        ready: true,
        reason: 'ok',
      });
      expect(isLikelyComplete('typescript', code, { allowJsx: true, isJsxFile: true })).toEqual({
        ready: true,
        reason: 'ok',
      });
    }

    const incompleteCases = [
      "if (a < b) { foo() }\nrender('hello\n<div>ok</div>",
      'const s = <string>x;\nconst t = "open',
      "render(<div>{ 'unclosed\n</div>)",
    ];

    for (const code of incompleteCases) {
      expect(isLikelyComplete('typescript', code, { allowJsx: true })).toEqual({
        ready: false,
        reason: 'incomplete',
      });
    }
  });

  it('recognizes regex literals after !, ;, ~, else, do, in, of, and instanceof', () => {
    expect(stripJsCommentsAndStrings('if (!/<div>/.test(s)) {}')).not.toContain('<div>');
    expect(stripJsCommentsAndStrings('const a = 1; /<div>/.test(s)')).not.toContain('<div>');
    expect(stripJsCommentsAndStrings('if (a) foo(); else /<div>/.test(s)')).not.toContain('<div>');
    expect(stripJsCommentsAndStrings('const x = ~/<div>/.test(s)')).not.toContain('<div>');

    const validRegexCases = [
      'if (!/<div>/.test(s)) {}',
      "if (!/'/.test(s)) {}",
      "const a = 1; /'/.test(s)",
      "const a = ~/'/.test(s)",
      "if (a) foo(); else /'/.test(s)",
      "do /'/.test(s); while (false)",
      "const ok = 'test' in /'/",
      "for (const x of [/'/]) {}",
      "const ok = a instanceof /'/",
    ];

    for (const code of validRegexCases) {
      expect(isLikelyComplete('javascript', code, { allowJsx: true })).toEqual({
        ready: true,
        reason: 'ok',
      });
    }
  });

  it('keeps TS postfix ! and member-property division ready without triggering regex or JSX modes', () => {
    const divisionCases = [
      'const x = a / 2;',
      'const x = a! / 2;',
      'const x = a!! / 2;',
      'arr.pop()! / 2;\nconsole.log(x);',
      'arr[0]! / 2;',
      'stats.in / 2;',
      'stats?.in / 2;',
      'stats.of / 2;',
      'stats.default / 2;',
      'stats.return / 2;',
      'stats.in! / 2;',
      'const x = (a + b) / 2;',
      'const x = fn() / 2;',
      'const x = obj.if(ok) / 2;',
      'const x = { a: 1 } / 2;',
      'const x = ({ a: 1 }) / 2;',
      'const f = function() {} / 2;',
      'const C = class {} / 2;',
      'const f = () => {} / 2;',
    ];

    for (const code of divisionCases) {
      expect(isLikelyComplete('typescript', code), `default: ${code}`).toEqual({
        ready: true,
        reason: 'ok',
      });
      expect(isLikelyComplete('typescript', code, { allowJsx: true }), `jsx: ${code}`).toEqual({
        ready: true,
        reason: 'ok',
      });
    }

    expect(
      isLikelyComplete('typescript', "const ok = a!<b && /'/.test(s);", { allowJsx: true })
    ).toEqual({
      ready: true,
      reason: 'ok',
    });
  });

  it('does not match closing tags inside strings, templates, or comments when disambiguating TS casts and generics', () => {
    const tsCases = [
      'const a = <string>x;\nconst html = "</string>";',
      "const a = <string>x;\nconst html = '</string>';",
      'const a = <string>x;\nconst html = `</string>`;',
      'const a = <string>x;\n/* </string> */',
      'const f = <T>(x: T) => x;\n// </T>',
      'const f = <T>(x: T) => {\n  const s = "</T>";\n  return x;\n};',
    ];

    for (const code of tsCases) {
      expect(isLikelyComplete('typescript', code, { allowJsx: true }), code).toEqual({
        ready: true,
        reason: 'ok',
      });
      const stripped = stripJsCommentsAndStrings(code);
      expect(stripped, code).not.toContain('</string>');
      expect(stripped, code).not.toContain('</T>');
    }
  });

  it('masks regex literals after comparison <, control-flow ), statement }, and default', () => {
    const regexCases = [
      "const ok = a</foo'/.source.length;",
      "if (ok) /'/.test(s)",
      "while (ok) /'/.test(s)",
      "for (let i = 0; i < 1; i++) /'/.test(s)",
      "if (ok) {} /'/.test(s)",
      "try {} catch (e) {} /'/.test(s)",
      "function f() {} /'/.test(s)",
      "foo()\nfunction f() {}\n/'/.test(s)",
      "const f = () => {}\n/'/.test(s)",
      "export default /'/",
      "if (ok) !/'/.test(s)",
    ];

    for (const code of regexCases) {
      expect(isLikelyComplete('javascript', code), `default: ${code}`).toEqual({
        ready: true,
        reason: 'ok',
      });
      expect(isLikelyComplete('typescript', code, { allowJsx: true }), `jsx: ${code}`).toEqual({
        ready: true,
        reason: 'ok',
      });
    }

    expect(stripJsCommentsAndStrings('const ok = a</foo/.source.length;')).not.toContain('</foo');
    expect(stripJsCommentsAndStrings('const ok = a</foo>/.source.length;')).not.toContain('</foo>');
    expect(stripJsCommentsAndStrings('if (ok) /<>/.test(s);')).not.toContain('<>');
    expect(stripJsCommentsAndStrings('if (ok) {} /<>/.test(s);')).not.toContain('<>');
    expect(stripJsCommentsAndStrings('export default /<>/;')).not.toContain('<>');
  });
});
