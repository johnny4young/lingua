import type { RelativePath } from './fs/brandedIds';

/** Project text search contract shared by the desktop bridge and the web adapter. */
export interface FsSearchOptions {
  caseSensitive?: boolean;
  /** When true, include files normally ignored by `.gitignore`. Defaults to false. */
  includeGitIgnored?: boolean;
  /** Maximum matches returned per file. Defaults to 20. */
  maxMatchesPerFile?: number;
  /** Hard cap on total matches across the search. Defaults to 500. */
  maxTotalMatches?: number;
  /** Skip files larger than this (bytes). Defaults to 1,000,000. */
  maxFileSize?: number;
  /** Abort once this many files have been opened. Defaults to 5,000. */
  maxFilesScanned?: number;
}

export interface FsSearchMatch {
  line: number;
  column: number;
  preview: string;
  matchStart: number;
  matchEnd: number;
}

export interface FsSearchResult {
  /** Path relative to the capability's project root. */
  relativePath: RelativePath;
  matches: FsSearchMatch[];
}

export interface FsSearchResponse {
  results: FsSearchResult[];
  /** True when the search stopped at its file limit, so files may be missing. */
  filesCapped?: boolean;
  /** True when ripgrep hit its deadline and returned partial matches. */
  timedOut?: boolean;
}
