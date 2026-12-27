/** File extensions Lingua maps to each language for source targets. */
export const CLI_SOURCE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  javascript: ['.js', '.mjs', '.cjs'],
  typescript: ['.ts', '.mts', '.cts'],
  python: ['.py'],
  go: ['.go'],
  rust: ['.rs'],
  ruby: ['.rb'],
  lua: ['.lua'],
};
