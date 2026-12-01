const CMD_META_CHARACTERS = /([()\][%!^"`<>&|;,= \t*?])/gu;
const CMD_FORBIDDEN_CHARACTERS = /[\r\n\0]/u;

/** cmd.exe cannot carry CR, LF or NUL through a shim line, so callers reject them as bad input first. */
export function isCmdShimSafeArgument(value: string): boolean {
  return !CMD_FORBIDDEN_CHARACTERS.test(value);
}

function assertSafeCmdShimToken(value: string): void {
  if (!isCmdShimSafeArgument(value)) {
    throw new Error('Windows command shim arguments cannot contain CR, LF, or NUL bytes.');
  }
}

function escapeCmdShimArgument(argument: string): string {
  assertSafeCmdShimToken(argument);
  const quoted = `"${argument.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\*)$/u, '$1$1')}"`;
  // Twice: once for the cmd.exe /c line, once for the shim's own %* expansion.
  return quoted.replace(CMD_META_CHARACTERS, '^$1').replace(CMD_META_CHARACTERS, '^$1');
}

/**
 * Argv for `<COMSPEC> /d /s /c "<line>"` running a `.cmd`/`.bat` shim, to spawn
 * with `windowsVerbatimArguments`. Escaping the shim path and every argument
 * keeps spaces, parentheses and `^` intact through both cmd.exe parses.
 */
export function cmdShimVerbatimArgs(shimPath: string, args: readonly string[]): string[] {
  assertSafeCmdShimToken(shimPath);
  const commandLine = [shimPath.replace(CMD_META_CHARACTERS, '^$1'), ...args.map(escapeCmdShimArgument)];
  return ['/d', '/s', '/c', `"${commandLine.join(' ')}"`];
}
