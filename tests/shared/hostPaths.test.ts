import { describe, expect, it } from 'vitest';

import { createHostPathScrubber, expandHostPathVariants } from '../../src/shared/hostPaths';

describe('hostPaths', () => {
  it('expands POSIX, Windows drive, escaped backslash, and file:// variants', () => {
    const posix = expandHostPathVariants('/Users/alice/my app', '<workspace>').map(v => v.from);
    expect(posix).toContain('/Users/alice/my app');
    expect(posix).toContain('/Users/alice/my%20app');
    expect(posix).toContain('file:///Users/alice/my app');
    expect(posix).toContain('file:///Users/alice/my%20app');

    const win = expandHostPathVariants('C:\\Users\\alice\\my app', '<workspace>').map(v => v.from);
    expect(win).toContain('C:/Users/alice/my app');
    expect(win).toContain('C:\\Users\\alice\\my app');
    expect(win).toContain('C:\\\\Users\\\\alice\\\\my app');
    expect(win).toContain('file:///C:/Users/alice/my app');
    expect(win).toContain('file:///C:/Users/alice/my%20app');
    expect(win).toContain('file:///C%3A/Users/alice/my%20app');

    expect(expandHostPathVariants('/', '<workspace>')).toEqual([]);
    expect(expandHostPathVariants('', '<workspace>')).toEqual([]);
    const trailing = createHostPathScrubber([{ from: '/Users/alice/', to: '<home>' }]);
    expect(trailing.scrub('cat /Users/alice')).toBe('cat <home>');

    const dollar = createHostPathScrubber([{ from: '/Users/alice', to: '$&<home>' }]);
    expect(dollar.scrub('/Users/alice/x')).toBe('$&<home>/x');
  });

  it('applies longest-first precedence so project root wins over parent home dir', () => {
    const scrubber = createHostPathScrubber([
      { from: '/Users/alice', to: '<home>' },
      { from: '/Users/alice/repo', to: '<workspace>' },
    ]);
    expect(scrubber.scrub('at file:///Users/alice/repo/src/a.js and /Users/alice/.config')).toBe(
      'at <workspace>/src/a.js and <home>/.config'
    );
  });

  it('only scrubs whole path segments', () => {
    const scrubber = createHostPathScrubber([
      { from: '/Users/me', to: '<home>' },
      { from: 'C:\\Users\\me', to: '<home>' },
    ]);
    expect(scrubber.scrub('/Users/meghan/x /Users/me.bak /Users/me/y /Users/me. /Users/me')).toBe(
      '/Users/meghan/x /Users/me.bak <home>/y <home>. <home>'
    );
    expect(scrubber.scrub('C:\\Users\\meghan C:\\Users\\me\\a C:\\\\Users\\\\me\\\\a')).toBe(
      'C:\\Users\\meghan <home>\\a <home>\\\\a'
    );
  });

  it('still scrubs a path followed by an encoded separator, space, quote, colon, query or fragment', () => {
    const scrubber = createHostPathScrubber([{ from: '/Users/me', to: '<home>' }]);
    for (const escape of ['%2F', '%2f', '%5C', '%20', '%09', '%22', '%27', '%3A', '%3F', '%23']) {
      expect(scrubber.scrub(`file:///Users/me${escape}secret`)).toBe(`<home>${escape}secret`);
    }
    expect(scrubber.scrub('/Users/me%41x /Users/me%C3%A9')).toBe('/Users/me%41x /Users/me%C3%A9');
  });

  it('respects caseInsensitive option', () => {
    const insensitive = createHostPathScrubber(
      [{ from: '/Users/Alice/Repo', to: '<workspace>' }],
      { caseInsensitive: true }
    );
    expect(insensitive.scrub('/users/alice/repo/main.ts')).toBe('<workspace>/main.ts');

    const sensitive = createHostPathScrubber(
      [{ from: '/Users/Alice/Repo', to: '<workspace>' }],
      { caseInsensitive: false }
    );
    expect(sensitive.scrub('/users/alice/repo/main.ts')).toBe('/users/alice/repo/main.ts');
  });
});
