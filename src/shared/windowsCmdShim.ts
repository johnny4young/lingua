const CMD_META_CHARACTERS = /([()\][%!^"`<>&|;, *?])/gu;

function escapeCmdShimArgument(argument: string): string {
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
  const commandLine = [shimPath.replace(CMD_META_CHARACTERS, '^$1'), ...args.map(escapeCmdShimArgument)];
  return ['/d', '/s', '/c', `"${commandLine.join(' ')}"`];
}
