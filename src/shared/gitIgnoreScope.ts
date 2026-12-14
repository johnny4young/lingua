import ignore, { type Ignore } from 'ignore';

interface GitIgnoreLevel {
  base: string;
  matcher: Ignore;
}

/** The `.gitignore` files that apply inside one directory, outermost first. */
export class GitIgnoreScope {
  private constructor(private readonly levels: readonly GitIgnoreLevel[]) {}

  static readonly empty = new GitIgnoreScope([]);

  /** `directory` is relative to the searched root; '' is the root itself. */
  enter(directory: string, gitignoreContent: string): GitIgnoreScope {
    const matcher = ignore({ ignorecase: false }).add(gitignoreContent.replace(/^﻿/, ''));
    return new GitIgnoreScope([
      ...this.levels,
      { base: directory === '' ? '' : `${directory}/`, matcher },
    ]);
  }

  /** The deepest `.gitignore` with an opinion wins, as in Git. */
  ignores(relativePath: string, isDirectory: boolean): boolean {
    for (let index = this.levels.length - 1; index >= 0; index -= 1) {
      const { base, matcher } = this.levels[index]!;
      const verdict = matcher.test(
        `${relativePath.slice(base.length)}${isDirectory ? '/' : ''}`
      );
      if (verdict.ignored) return true;
      if (verdict.unignored) return false;
    }
    return false;
  }
}
