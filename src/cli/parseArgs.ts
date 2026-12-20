/**
 * Argv parser.
 *
 * Tiny hand-rolled parser (no commander dep) covering the v1 command
 * surface:
 *
 *   lingua utility <utility-id> [--input <file>] [--json] [--quiet]
 *                               [--option key=value ...]
 *   lingua capsule validate <file> [--json] [--quiet]
 *   lingua capsule replay <file> [--timeout <ms>] [--json] [--quiet]
 *   lingua run <file-or-directory> [--stdin <file>] [--timeout <ms>]
 *              [--env NAME=value ...] [--json] [--quiet] [-- args...]
 *   lingua repro pack <capsule> --entry <path> [--file <path> ...] [--root <dir>]
 *                    [--node <major>]
 *   lingua repro review <envelope> [--json] [--quiet]
 *   lingua repro run <envelope> --approve <token> [--json] [--quiet]
 *   lingua list utilities [--json]
 *   lingua completion [bash|zsh|fish|install] [--yes] [--dry-run]
 *   lingua --version
 *   lingua --help | lingua <cmd> --help
 *
 * Anything unrecognized throws a `CliUsageError` so the entry can
 * map it to exit code 1 with a clean message. The closed flag
 * whitelist per command keeps drift detectable — adding a new flag
 * is a code change in this file, not a silent acceptance.
 */

import {
  CLI_COLOR_MODES,
  CLI_COMPLETION_SHELLS,
  isCliColorMode,
  isCliCompletionShell,
  type CliColorMode,
  type CliCompletionShell,
} from './commandModel';
import { allowedFlagsText, CLI_COMMAND_FLAGS, CLI_GLOBAL_FLAGS } from './commandSpec';

export class CliUsageError extends Error {
  /** Marker so the dispatcher can branch without `instanceof` brittleness. */
  readonly isCliUsageError = true;
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export type CliCommandName =
  | 'utility'
  | 'project-check'
  | 'http-run'
  | 'capsule-validate'
  | 'capsule-replay'
  | 'capsule-verify'
  | 'capsule-verify-suite'
  | 'capsule-diff'
  | 'repro-pack'
  | 'repro-review'
  | 'repro-run'
  | 'run'
  | 'list-utilities'
  | 'completion'
  | 'completion-install'
  | 'capabilities'
  | 'mcp'
  | 'open'
  | 'help'
  | 'version';

export interface ParsedArgs {
  command: CliCommandName;
  /**
   * Positional arguments left over after subcommand identification.
   * For `utility`, this is `[utilityId]`. For `capsule validate`
   * it's `[filePath]`. For `list utilities` + `version` it's `[]`.
   */
  positionals: ReadonlyArray<string>;
  flags: {
    json: boolean;
    quiet: boolean;
    /** ANSI styling policy for human-facing diagnostics/help. */
    color: CliColorMode;
    /** `--input <path>`. Only used by the `utility` command. */
    input?: string;
    /** `--stdin <path>`. Only used by `run`. */
    stdin?: string;
    /** `--save-capsule <path>`. Only used by `run`. */
    saveCapsule?: string;
    /** `--max-bytes <n>`. Only used by `capsule diff`. */
    maxBytes?: number;
    /** Parent-owned execution timeout in milliseconds. */
    timeoutMs?: number;
    target?: string;
    root?: string;
    /** `--entry <path>`. Only used by `repro pack`. */
    entry?: string;
    /** `--file <path>` repeated. Only used by `repro pack`. */
    files: ReadonlyArray<string>;
    /** `--node <major>`. Only used by `repro pack`. */
    nodeMajor?: number;
    /** `--approve <token>`. Only used by `repro run`. */
    approve?: string;
    /** Explicit environment entries passed to an executed program. */
    env: ReadonlyArray<{ key: string; value: string }>;
    /** Exported HTTP environment file path for `http run --env <file>`. */
    envFile?: string;
    /** Environment variable names to read from `process.env` for `http run`. */
    varFromEnv: ReadonlyArray<string>;
    /** Response body cap in bytes for `http run --max-body <bytes>`. */
    maxBodyBytes?: number;
    /** Opt-in to non-loopback private/metadata ranges for `http run`. */
    allowPrivateHosts: boolean;
    /** Arguments after `--`, forwarded byte-for-byte to `run` targets. */
    programArgs: ReadonlyArray<string>;
    /** `--option key=value` repeated. Only used by the `utility` command. */
    options: ReadonlyArray<{ key: string; value: string }>;
    /** `--help` requested anywhere in the argv. */
    help: boolean;
    /** Approve a guided completion install without an interactive prompt. */
    yes: boolean;
    /** Show the completion install plan without writing files. */
    dryRun: boolean;
    /** Override Desktop MCP session file path (`lingua mcp`). */
    sessionFile?: string;
  };
}

interface InProgressFlags {
  json: boolean;
  quiet: boolean;
  color: CliColorMode;
  input?: string;
  stdin?: string;
  saveCapsule?: string;
  maxBytes?: number;
  timeoutMs?: number;
  target?: string;
  root?: string;
  entry?: string;
  files: string[];
  nodeMajor?: number;
  approve?: string;
  env: Array<{ key: string; value: string }>;
  envFile?: string;
  varFromEnv: string[];
  maxBodyBytes?: number;
  allowPrivateHosts: boolean;
  programArgs: string[];
  options: Array<{ key: string; value: string }>;
  help: boolean;
  yes: boolean;
  dryRun: boolean;
  sessionFile?: string;
}

/** Parse the argv tail (after the node bin + script path). */
export function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const extracted = extractColorFlag(argv);
  const args = extracted.argv;

  // No args at all → top-level help.
  if (args.length === 0) {
    return finalize('help', [], freshFlags(extracted.color));
  }

  const first = args[0]!;
  if (first === '--version' || first === '-v') {
    if (args.length > 1) {
      throw new CliUsageError(
        `--version does not accept additional arguments (got: ${args.slice(1).join(' ')})`
      );
    }
    return finalize('version', [], freshFlags(extracted.color));
  }
  if (first === '--help' || first === '-h') {
    return finalize('help', [], { ...freshFlags(extracted.color), help: true });
  }

  // Subcommand dispatch.
  if (first === 'utility') {
    return parseUtility(args.slice(1), extracted.color);
  }
  if (first === 'run') {
    return parseRun(args.slice(1), extracted.color);
  }
  if (first === 'project') {
    return parseProject(args.slice(1), extracted.color);
  }
  if (first === 'http') {
    return parseHttp(args.slice(1), extracted.color);
  }
  if (first === 'capsule') {
    return parseCapsule(args.slice(1), extracted.color);
  }
  if (first === 'repro') {
    return parseRepro(args.slice(1), extracted.color);
  }
  if (first === 'list') {
    return parseList(args.slice(1), extracted.color);
  }
  if (first === 'completion') {
    return parseCompletion(args.slice(1), extracted.color);
  }
  if (first === 'capabilities') {
    return parseCapabilities(args.slice(1), extracted.color);
  }
  if (first === 'mcp') {
    return parseMcp(args.slice(1), extracted.color);
  }
  if (first === 'open') {
    return parseOpen(args.slice(1), extracted.color);
  }

  throw new CliUsageError(`Unknown command "${first}". Run "lingua --help" for usage.`);
}

function freshFlags(color: CliColorMode = 'auto'): InProgressFlags {
  return {
    json: false,
    quiet: false,
    color,
    options: [],
    env: [],
    varFromEnv: [],
    allowPrivateHosts: false,
    files: [],
    programArgs: [],
    help: false,
    yes: false,
    dryRun: false,
  };
}

function finalize(
  command: CliCommandName,
  positionals: ReadonlyArray<string>,
  flags: InProgressFlags
): ParsedArgs {
  return {
    command,
    positionals,
    flags: {
      json: flags.json,
      quiet: flags.quiet,
      color: flags.color,
      ...(flags.input !== undefined ? { input: flags.input } : {}),
      ...(flags.stdin !== undefined ? { stdin: flags.stdin } : {}),
      ...(flags.saveCapsule !== undefined ? { saveCapsule: flags.saveCapsule } : {}),
      ...(flags.maxBytes !== undefined ? { maxBytes: flags.maxBytes } : {}),
      ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
      ...(flags.target !== undefined ? { target: flags.target } : {}),
      ...(flags.root !== undefined ? { root: flags.root } : {}),
      ...(flags.entry !== undefined ? { entry: flags.entry } : {}),
      files: flags.files,
      ...(flags.nodeMajor !== undefined ? { nodeMajor: flags.nodeMajor } : {}),
      ...(flags.approve !== undefined ? { approve: flags.approve } : {}),
      options: flags.options,
      env: flags.env,
      ...(flags.envFile !== undefined ? { envFile: flags.envFile } : {}),
      varFromEnv: flags.varFromEnv,
      ...(flags.maxBodyBytes !== undefined ? { maxBodyBytes: flags.maxBodyBytes } : {}),
      allowPrivateHosts: flags.allowPrivateHosts,
      programArgs: flags.programArgs,
      help: flags.help,
      yes: flags.yes,
      dryRun: flags.dryRun,
      ...(flags.sessionFile !== undefined ? { sessionFile: flags.sessionFile } : {}),
    },
  };
}

function parseRun(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const separator = rest.indexOf('--');
  const commandArgs = separator >= 0 ? rest.slice(0, separator) : rest;
  const flags = freshFlags(color);
  if (separator >= 0) flags.programArgs = rest.slice(separator + 1);
  const positionals: string[] = [];

  for (let index = 0; index < commandArgs.length; index += 1) {
    const arg = commandArgs[index]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg === '--stdin') {
      flags.stdin = requireFlagValue(commandArgs, index, '--stdin');
      index += 1;
      continue;
    }
    if (arg.startsWith('--stdin=')) {
      flags.stdin = nonEmptyInlineValue(arg, '--stdin');
      continue;
    }
    if (arg === '--timeout') {
      flags.timeoutMs = parseTimeout(requireFlagValue(commandArgs, index, '--timeout'));
      index += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      flags.timeoutMs = parseTimeout(nonEmptyInlineValue(arg, '--timeout'));
      continue;
    }
    if (arg === '--env') {
      flags.env.push(parseEnvironmentKv(requireFlagValue(commandArgs, index, '--env')));
      index += 1;
      continue;
    }
    if (arg.startsWith('--env=')) {
      flags.env.push(parseEnvironmentKv(nonEmptyInlineValue(arg, '--env')));
      continue;
    }
    if (arg === '--save-capsule' || arg.startsWith('--save-capsule=')) {
      if (flags.saveCapsule !== undefined) {
        throw new CliUsageError('--save-capsule may be supplied once.');
      }
      flags.saveCapsule =
        arg === '--save-capsule'
          ? requireFlagValue(commandArgs, index++, '--save-capsule')
          : nonEmptyInlineValue(arg, '--save-capsule');
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua run". Allowed: ${allowedFlagsText('run')}`
      );
    }
    positionals.push(arg);
  }

  assertSingleTarget('lingua run', positionals, flags.help, '<file-or-directory>');
  return finalize('run', positionals, flags);
}

function parseProject(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  if (rest.length === 0) {
    throw new CliUsageError('lingua project requires a subcommand. Available: check [<dir>]');
  }
  const sub = rest[0]!;
  if (sub === '--help' || sub === '-h') {
    return finalize('project-check', [], { ...freshFlags(color), help: true });
  }
  if (sub !== 'check') {
    throw new CliUsageError(`Unknown project subcommand "${sub}". Available: check [<dir>]`);
  }
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua project check". Allowed: ${allowedFlagsText('project-check')}`
      );
    }
    positionals.push(arg);
  }
  if (!flags.help && positionals.length > 1) {
    throw new CliUsageError(
      `lingua project check accepts at most one <dir>; got ${positionals.length}: ${positionals.join(', ')}`
    );
  }
  return finalize('project-check', positionals, flags);
}

function parseHttp(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  if (rest.length === 0) {
    throw new CliUsageError('lingua http requires a subcommand. Available: run <file.json> ...');
  }
  const sub = rest[0]!;
  if (sub === '--help' || sub === '-h') {
    return finalize('http-run', [], { ...freshFlags(color), help: true });
  }
  if (sub !== 'run') {
    throw new CliUsageError(`Unknown http subcommand "${sub}". Available: run <file.json> ...`);
  }
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let index = 1; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg === '--allow-private-hosts') {
      flags.allowPrivateHosts = true;
      continue;
    }
    if (arg === '--env') {
      if (flags.envFile !== undefined) throw new CliUsageError('--env may be supplied once.');
      flags.envFile = requireFlagValue(rest, index++, '--env');
      continue;
    }
    if (arg.startsWith('--env=')) {
      if (flags.envFile !== undefined) throw new CliUsageError('--env may be supplied once.');
      flags.envFile = nonEmptyInlineValue(arg, '--env');
      continue;
    }
    if (arg === '--var-from-env') {
      flags.varFromEnv.push(parseEnvVarName(requireFlagValue(rest, index++, '--var-from-env')));
      continue;
    }
    if (arg.startsWith('--var-from-env=')) {
      flags.varFromEnv.push(parseEnvVarName(nonEmptyInlineValue(arg, '--var-from-env')));
      continue;
    }
    if (arg === '--timeout') {
      flags.timeoutMs = parseTimeout(requireFlagValue(rest, index++, '--timeout'));
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      flags.timeoutMs = parseTimeout(nonEmptyInlineValue(arg, '--timeout'));
      continue;
    }
    if (arg === '--max-body') {
      flags.maxBodyBytes = parseMaxBodyBytes(requireFlagValue(rest, index++, '--max-body'));
      continue;
    }
    if (arg.startsWith('--max-body=')) {
      flags.maxBodyBytes = parseMaxBodyBytes(nonEmptyInlineValue(arg, '--max-body'));
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua http run". Allowed: ${allowedFlagsText('http-run')}`
      );
    }
    positionals.push(arg);
  }
  if (!flags.help && positionals.length === 0) {
    throw new CliUsageError('lingua http run requires at least one <file.json> positional.');
  }
  return finalize('http-run', positionals, flags);
}

function parseEnvVarName(raw: string): string {
  if (raw.includes('=')) {
    throw new CliUsageError(
      '--var-from-env takes an environment variable NAME, not NAME=value (keep secrets out of argv).'
    );
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(raw)) {
    throw new CliUsageError(`--var-from-env has an invalid variable name "${raw}"`);
  }
  return raw;
}

function parseMaxBodyBytes(raw: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new CliUsageError(`--max-body expects integer bytes; got "${raw}"`);
  }
  const bytes = Number(raw);
  if (bytes < 0 || bytes > 4 * 1024 * 1024) {
    throw new CliUsageError('--max-body must be between 0 and 4194304 bytes');
  }
  return bytes;
}

function parseUtility(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg === '--input') {
      flags.input = requireFlagValue(rest, i++, '--input');
      continue;
    }
    if (arg.startsWith('--input=')) {
      flags.input = nonEmptyInlineValue(arg, '--input');
      continue;
    }
    if (arg === '--option') {
      flags.options.push(parseOptionKv(requireFlagValue(rest, i++, '--option')));
      continue;
    }
    if (arg.startsWith('--option=')) {
      flags.options.push(parseOptionKv(nonEmptyInlineValue(arg, '--option')));
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua utility". Allowed: ${allowedFlagsText('utility')}`
      );
    }
    positionals.push(arg);
  }
  if (!flags.help && positionals.length === 0) {
    throw new CliUsageError(
      'lingua utility requires a <utility-id> positional. Run "lingua list utilities" to see the available ids.'
    );
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      `lingua utility accepts a single <utility-id>; got ${positionals.length}: ${positionals.join(', ')}`
    );
  }
  return finalize('utility', positionals, flags);
}

function parseCapsule(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  if (rest.length === 0) {
    throw new CliUsageError(
      'lingua capsule requires a subcommand. Available: validate <file>, replay <file>, verify <file>, verify-suite <suite>, diff <baseline> [<candidate> | --target <file>]'
    );
  }
  const sub = rest[0]!;
  if (sub === '--help' || sub === '-h') {
    return finalize('capsule-validate', [], { ...freshFlags(color), help: true });
  }
  if (sub === 'diff') {
    return parseCapsuleDiff(rest.slice(1), color);
  }
  if (sub === 'verify-suite')
    return parseCapsuleReplay(rest.slice(1), color, 'capsule-verify-suite');
  if (sub === 'verify') {
    return parseCapsuleReplay(rest.slice(1), color, 'capsule-verify');
  }
  if (sub === 'replay') {
    return parseCapsuleReplay(rest.slice(1), color);
  }
  if (sub !== 'validate') {
    throw new CliUsageError(
      `Unknown capsule subcommand "${sub}". Available: validate <file>, replay <file>, verify <file>, verify-suite <suite>, diff <baseline> [<candidate> | --target <file>]`
    );
  }
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg.startsWith('-') && arg !== '-') {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua capsule validate". Allowed: ${allowedFlagsText('capsule-validate')}`
      );
    }
    positionals.push(arg);
  }
  if (!flags.help && positionals.length === 0) {
    throw new CliUsageError('lingua capsule validate requires a <file> positional.');
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      `lingua capsule validate accepts a single <file>; got ${positionals.length}: ${positionals.join(', ')}`
    );
  }
  return finalize('capsule-validate', positionals, flags);
}

function parseCapsuleReplay(
  rest: ReadonlyArray<string>,
  color: CliColorMode,
  command: 'capsule-replay' | 'capsule-verify' | 'capsule-verify-suite' = 'capsule-replay'
): ParsedArgs {
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if ((arg === '--target' || arg.startsWith('--target=')) && command === 'capsule-verify') {
      if (flags.target !== undefined) throw new CliUsageError('--target may be supplied once.');
      flags.target =
        arg === '--target'
          ? requireFlagValue(rest, index++, '--target')
          : nonEmptyInlineValue(arg, '--target');
      continue;
    }
    if ((arg === '--root' || arg.startsWith('--root=')) && command === 'capsule-verify-suite') {
      if (flags.root !== undefined) throw new CliUsageError('--root may be supplied once.');
      flags.root =
        arg === '--root'
          ? requireFlagValue(rest, index++, '--root')
          : nonEmptyInlineValue(arg, '--root');
      continue;
    }
    if (arg === '--timeout') {
      flags.timeoutMs = parseTimeout(requireFlagValue(rest, index, '--timeout'));
      index += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      flags.timeoutMs = parseTimeout(nonEmptyInlineValue(arg, '--timeout'));
      continue;
    }
    if (arg === '--env') {
      flags.env.push(parseEnvironmentKv(requireFlagValue(rest, index, '--env')));
      index += 1;
      continue;
    }
    if (arg.startsWith('--env=')) {
      flags.env.push(parseEnvironmentKv(nonEmptyInlineValue(arg, '--env')));
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua capsule ${command.slice(8)}". Allowed: ${allowedFlagsText(command)}`
      );
    }
    positionals.push(arg);
  }
  assertSingleTarget(`lingua capsule ${command.slice(8)}`, positionals, flags.help, '<file>');
  return finalize(command, positionals, flags);
}

function parseMaxDiffBytes(raw: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new CliUsageError(`--max-bytes expects integer bytes; got "${raw}"`);
  }
  const bytes = Number(raw);
  if (bytes < 256 || bytes > 1_048_576) {
    throw new CliUsageError('--max-bytes must be between 256 and 1048576 bytes');
  }
  return bytes;
}

function parseCapsuleDiff(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (parseGlobalFlag(arg, flags)) continue;
    if (arg === '--target' || arg.startsWith('--target=')) {
      if (flags.target !== undefined) throw new CliUsageError('--target may be supplied once.');
      flags.target =
        arg === '--target'
          ? requireFlagValue(rest, index++, '--target')
          : nonEmptyInlineValue(arg, '--target');
      continue;
    }
    if (arg === '--max-bytes' || arg.startsWith('--max-bytes=')) {
      if (flags.maxBytes !== undefined) throw new CliUsageError('--max-bytes may be supplied once.');
      flags.maxBytes = parseMaxDiffBytes(
        arg === '--max-bytes'
          ? requireFlagValue(rest, index++, '--max-bytes')
          : nonEmptyInlineValue(arg, '--max-bytes')
      );
      continue;
    }
    if (arg === '--timeout') {
      flags.timeoutMs = parseTimeout(requireFlagValue(rest, index++, '--timeout'));
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      flags.timeoutMs = parseTimeout(nonEmptyInlineValue(arg, '--timeout'));
      continue;
    }
    if (arg === '--env') {
      flags.env.push(parseEnvironmentKv(requireFlagValue(rest, index++, '--env')));
      continue;
    }
    if (arg.startsWith('--env=')) {
      flags.env.push(parseEnvironmentKv(nonEmptyInlineValue(arg, '--env')));
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua capsule diff". Allowed: ${allowedFlagsText('capsule-diff')}`
      );
    }
    positionals.push(arg);
  }
  if (!flags.help) {
    if (flags.target !== undefined) {
      if (positionals.length !== 1) {
        throw new CliUsageError(
          'lingua capsule diff with --target accepts exactly one <baseline> capsule positional.'
        );
      }
    } else {
      if (positionals.length !== 2) {
        throw new CliUsageError(
          'lingua capsule diff expects <baseline> <candidate>, or <baseline> --target <file>.'
        );
      }
      if (flags.timeoutMs !== undefined || flags.env.length > 0) {
        throw new CliUsageError(
          '--timeout and --env apply only when diffing against a live --target <file>.'
        );
      }
    }
  }
  return finalize('capsule-diff', positionals, flags);
}

const REPRO_SUBCOMMANDS = 'pack <capsule>, review <envelope>, run <envelope>';

/** The value-taking flags of a repro subcommand: its spec entry without the global flags. */
function reproValueFlags(command: 'repro-pack' | 'repro-review' | 'repro-run'): readonly string[] {
  const globals: readonly string[] = CLI_GLOBAL_FLAGS;
  return CLI_COMMAND_FLAGS[command].filter((flag) => !globals.includes(flag));
}

function parseRepro(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  if (rest.length === 0) {
    throw new CliUsageError(`lingua repro requires a subcommand. Available: ${REPRO_SUBCOMMANDS}`);
  }
  const sub = rest[0]!;
  if (sub === '--help' || sub === '-h') {
    return finalize('repro-review', [], { ...freshFlags(color), help: true });
  }
  const command =
    sub === 'pack'
      ? 'repro-pack'
      : sub === 'review'
        ? 'repro-review'
        : sub === 'run'
          ? 'repro-run'
          : null;
  if (!command) {
    throw new CliUsageError(`Unknown repro subcommand "${sub}". Available: ${REPRO_SUBCOMMANDS}`);
  }
  const allowed = reproValueFlags(command);
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (let index = 1; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (parseGlobalFlag(arg, flags)) continue;
    const name = arg.split('=')[0]!;
    if (allowed.includes(name)) {
      const value = arg.includes('=')
        ? nonEmptyInlineValue(arg, name)
        : requireFlagValue(rest, index++, name);
      if (name === '--file') {
        flags.files.push(value);
      } else if (name === '--node') {
        if (flags.nodeMajor !== undefined) throw new CliUsageError('--node may be supplied once.');
        flags.nodeMajor = parseNodeMajor(value);
      } else {
        const key = name.slice(2) as 'entry' | 'root' | 'approve';
        if (flags[key] !== undefined) throw new CliUsageError(`${name} may be supplied once.`);
        flags[key] = value;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua repro ${sub}". Allowed: ${allowedFlagsText(command)}`
      );
    }
    positionals.push(arg);
  }
  assertSingleTarget(
    `lingua repro ${sub}`,
    positionals,
    flags.help,
    command === 'repro-pack' ? '<capsule>' : '<envelope>'
  );
  if (!flags.help && command === 'repro-pack' && flags.entry === undefined) {
    throw new CliUsageError('lingua repro pack requires --entry <path>.');
  }
  if (!flags.help && command === 'repro-run' && flags.approve === undefined) {
    throw new CliUsageError(
      'lingua repro run requires --approve <token> from lingua repro review.'
    );
  }
  return finalize(command, positionals, flags);
}

function parseNodeMajor(raw: string): number {
  if (!/^\d+$/u.test(raw))
    throw new CliUsageError('--node must be a Node.js major version, such as 26');
  return Number(raw);
}

function parseList(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  if (rest.length === 0) {
    throw new CliUsageError('lingua list requires a subcommand. Available: utilities');
  }
  const sub = rest[0]!;
  if (sub === '--help' || sub === '-h') {
    return finalize('list-utilities', [], { ...freshFlags(color), help: true });
  }
  if (sub !== 'utilities') {
    throw new CliUsageError(`Unknown list subcommand "${sub}". Available: utilities`);
  }
  const flags = freshFlags(color);
  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--quiet') {
      flags.quiet = true;
      continue;
    }
    throw new CliUsageError(
      `Unknown argument "${arg}" for "lingua list utilities". Allowed: ${allowedFlagsText('list-utilities')}`
    );
  }
  return finalize('list-utilities', [], flags);
}

function parseCompletion(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  const positionals: string[] = [];
  for (const arg of rest) {
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--yes') {
      flags.yes = true;
      continue;
    }
    if (arg === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua completion". Allowed: ${allowedFlagsText('completion')}`
      );
    }
    positionals.push(arg);
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      `lingua completion accepts one <shell>; got ${positionals.length}: ${positionals.join(', ')}`
    );
  }
  const shell = positionals[0];
  if (!flags.help && shell !== undefined && shell !== 'install' && !isCliCompletionShell(shell)) {
    throw new CliUsageError(
      `Unknown completion target "${shell}". Available: install, ${CLI_COMPLETION_SHELLS.join(', ')}`
    );
  }
  const installing = shell === undefined || shell === 'install';
  if (!installing && (flags.yes || flags.dryRun)) {
    throw new CliUsageError('--yes and --dry-run are only valid for completion installation');
  }
  return finalize(installing ? 'completion-install' : 'completion', positionals, flags);
}

function parseCapabilities(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  for (const arg of rest) {
    if (parseGlobalFlag(arg, flags)) continue;
    throw new CliUsageError(
      `Unknown argument "${arg}" for "lingua capabilities". Allowed: ${allowedFlagsText('capabilities')}`
    );
  }
  return finalize('capabilities', [], flags);
}

function parseMcp(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--session-file') {
      flags.sessionFile = requireFlagValue(rest, i++, '--session-file');
      continue;
    }
    if (arg.startsWith('--session-file=')) {
      flags.sessionFile = nonEmptyInlineValue(arg, '--session-file');
      continue;
    }
    throw new CliUsageError(
      `Unknown argument "${arg}" for "lingua mcp". Allowed: ${allowedFlagsText('mcp')}`
    );
  }
  return finalize('mcp', [], flags);
}

function parseOpen(rest: ReadonlyArray<string>, color: CliColorMode): ParsedArgs {
  const flags = freshFlags(color);
  const positionals: string[] = [];
  let endOfOptions = false;
  for (const arg of rest) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && parseGlobalFlag(arg, flags)) continue;
    if (!endOfOptions && arg === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-')) {
      throw new CliUsageError(
        `Unknown flag "${arg}" for "lingua open". Allowed: ${allowedFlagsText('open')}`
      );
    }
    positionals.push(arg);
  }
  assertSingleTarget('lingua open', positionals, flags.help, '<path>');
  return finalize('open', positionals, flags);
}

interface ExtractedColorFlag {
  argv: string[];
  color: CliColorMode;
}

/** Remove one global --color flag without touching program args after `--`. */
function extractColorFlag(argv: ReadonlyArray<string>): ExtractedColorFlag {
  const separator = argv.indexOf('--');
  const scanLimit = separator >= 0 ? separator : argv.length;
  const retained: string[] = [];
  let color: CliColorMode = 'auto';
  let seen = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (index >= scanLimit) {
      retained.push(arg);
      continue;
    }

    let raw: string | undefined;
    if (arg === '--color') {
      const next = argv[index + 1];
      if (next === undefined || index + 1 >= scanLimit) {
        throw new CliUsageError('--color requires a value: auto, always, or never');
      }
      raw = next;
      index += 1;
    } else if (arg.startsWith('--color=')) {
      raw = arg.slice('--color='.length);
    }

    if (raw === undefined) {
      retained.push(arg);
      continue;
    }
    if (seen) throw new CliUsageError('--color may be specified only once');
    if (!isCliColorMode(raw)) {
      throw new CliUsageError(
        `--color expects ${CLI_COLOR_MODES.join('|')}; got "${raw || '(empty)'}"`
      );
    }
    seen = true;
    color = raw;
  }
  return { argv: retained, color };
}

export function getCompletionShell(parsed: ParsedArgs): CliCompletionShell | undefined {
  if (parsed.command !== 'completion') return undefined;
  const shell = parsed.positionals[0];
  return shell !== undefined && isCliCompletionShell(shell) ? shell : undefined;
}

/** Parse a `key=value` token. Rejects empty keys but allows `=` inside the value. */
function parseOptionKv(raw: string): { key: string; value: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) {
    throw new CliUsageError(
      `--option expects "key=value" (got "${raw}"). Example: --option indent=4`
    );
  }
  return { key: raw.slice(0, eq), value: raw.slice(eq + 1) };
}

function parseGlobalFlag(arg: string, flags: InProgressFlags): boolean {
  if (arg === '--help' || arg === '-h') {
    flags.help = true;
    return true;
  }
  if (arg === '--json') {
    flags.json = true;
    return true;
  }
  if (arg === '--quiet') {
    flags.quiet = true;
    return true;
  }
  return false;
}

function requireFlagValue(args: ReadonlyArray<string>, index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new CliUsageError(`${flag} requires a value`);
  }
  return value;
}

function nonEmptyInlineValue(arg: string, flag: string): string {
  const value = arg.slice(`${flag}=`.length);
  if (!value) throw new CliUsageError(`${flag} requires a value`);
  return value;
}

function parseTimeout(raw: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new CliUsageError(`--timeout expects integer milliseconds; got "${raw}"`);
  }
  const timeoutMs = Number(raw);
  if (timeoutMs < 100 || timeoutMs > 300_000) {
    throw new CliUsageError('--timeout must be between 100 and 300000 milliseconds');
  }
  return timeoutMs;
}

function parseEnvironmentKv(raw: string): { key: string; value: string } {
  const parsed = parseOptionKv(raw);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(parsed.key)) {
    throw new CliUsageError(`--env has an invalid variable name "${parsed.key}"`);
  }
  return parsed;
}

function assertSingleTarget(
  command: string,
  positionals: ReadonlyArray<string>,
  help: boolean,
  label: string
): void {
  if (!help && positionals.length === 0) {
    throw new CliUsageError(`${command} requires a ${label} positional.`);
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      `${command} accepts one ${label}; got ${positionals.length}: ${positionals.join(', ')}`
    );
  }
}
