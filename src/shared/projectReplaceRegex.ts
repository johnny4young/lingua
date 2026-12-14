// Constructs that only mean what the user wrote under the `u` flag.
const UNICODE_ONLY_ESCAPE = /^(?:[^\\]|\\(?!u\{|p\{|P\{)[\s\S])*\\(?:u\{|p\{|P\{)/;

/**
 * Compiles a Project Replace pattern; throws SyntaxError when it is invalid.
 * `u` keeps emoji whole but rejects everyday patterns such as `foo() {` or `\"`,
 * so those fall back to the legacy grammar.
 */
export function compileProjectReplaceRegex(pattern: string, caseSensitive: boolean): RegExp {
  const flags = caseSensitive ? 'gm' : 'gim';
  try {
    return new RegExp(pattern, `${flags}u`);
  } catch (error) {
    if (UNICODE_ONLY_ESCAPE.test(pattern)) throw error;
    return new RegExp(pattern, flags);
  }
}
