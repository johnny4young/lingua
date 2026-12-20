// SPDX-License-Identifier: MIT
/**
 * User-facing CLI catalog shared by terminal help and generated documentation.
 * Keep this module dependency-free so Node can load it without booting the CLI.
 */

export interface CliHelpExample {
  command: string;
  description: string;
}

export interface CliHelpCommand {
  id: string;
  topLevel: string;
  invocation: string;
  summary: string;
  description: string;
  flags: ReadonlyArray<string>;
  examples: ReadonlyArray<CliHelpExample>;
}

export interface CliHelpFlag {
  id: string;
  syntax: string;
  summary: string;
  commands: ReadonlyArray<string>;
}

export interface CliHelpExitCode {
  code: number;
  name: string;
  summary: string;
}

export const CLI_HELP_CATALOG = {
  schemaVersion: 1,
  title: 'lingua — local code runner CLI',
  commands: [
    {
      id: 'utility',
      topLevel: 'utility',
      invocation:
        'lingua utility <utility-id> [--input <file>] [--json] [--quiet] [--option key=value ...]',
      summary: 'Run a focused developer utility from a pipe or file.',
      description:
        'Uses the same shared utility adapters as the desktop app without loading Electron or a renderer.',
      flags: ['input', 'option', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: `echo '{"a":1}' | lingua utility json-format`,
          description: 'Format piped JSON.',
        },
        {
          command: `echo 'cada 3 dias 8am' | lingua utility cron-phrase`,
          description: 'Turn a plain-words schedule (English or Spanish) into a cron expression.',
        },
        {
          command: 'lingua utility base64-encode --input README.md',
          description: 'Encode a file without opening the app.',
        },
      ],
    },
    {
      id: 'project-check',
      topLevel: 'project',
      invocation: 'lingua project check [<dir>] [--json] [--quiet]',
      summary: 'Validate committed .lingua/http/*.json and .lingua/sql/*.sql files.',
      description:
        'Runs the same parsers the app uses, flags invalid or degraded files with exit code 1, and warns on literal secrets.',
      flags: ['json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua project check . --json',
          description: 'Check every committed .lingua/ HTTP and SQL artifact before handoff.',
        },
      ],
    },
    {
      id: 'http-run',
      topLevel: 'http',
      invocation:
        'lingua http run <file.json> [<file.json> ...] [--env <file>] [--var-from-env NAME ...] [--timeout <ms>] [--max-body <bytes>] [--allow-private-hosts] [--json] [--quiet]',
      summary: 'Execute committed .lingua/http/*.json contracts and evaluate assertions.',
      description:
        'Interpolates non-secret exported environments plus --var-from-env secrets, enforces SSRF protections (loopback allowed by default), masks echoes and captures, and returns semantic exit codes.',
      flags: [
        'env',
        'var-from-env',
        'timeout',
        'max-body',
        'allow-private-hosts',
        'json',
        'quiet',
        'color',
        'help',
      ],
      examples: [
        {
          command: 'lingua http run .lingua/http/health.json --json',
          description: 'Run a committed HTTP contract and inspect status, assertions, and captures.',
        },
      ],
    },
    {
      id: 'capsule-validate',
      topLevel: 'capsule',
      invocation: 'lingua capsule validate <file> [--json] [--quiet]',
      summary: 'Validate a RunCapsuleV1 file without executing it.',
      description:
        'Checks size, JSON shape, schema compatibility, and required fields through the same validator used by Lingua.',
      flags: ['json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capsule validate ./run.capsule.json',
          description: 'Validate a capsule for a person reading terminal output.',
        },
        {
          command: 'lingua capsule validate ./run.capsule.json --json',
          description: 'Return a stable machine-readable result.',
        },
      ],
    },
    {
      id: 'capsule-replay',
      topLevel: 'capsule',
      invocation:
        'lingua capsule replay <file> [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]',
      summary: 'Verify and replay the single source stored in a Run Capsule.',
      description:
        'Verifies the recorded source hash, executes through the matching local runtime, and compares the fresh result with the recording.',
      flags: ['timeout', 'env', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capsule replay ./run.capsule.json --json',
          description: 'Replay and inspect the comparison envelope.',
        },
      ],
    },
    {
      id: 'capsule-verify',
      topLevel: 'capsule',
      invocation:
        'lingua capsule verify <file> [--target <file>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]',
      summary:
        'Strictly verify captured source or an explicit current file against recorded streams.',
      description:
        'Returns pass, fail, or inconclusive. Stream drift exits 5, incomplete evidence exits 6, and failed or timed-out runs keep exits 2-3. Execution uses the local CLI runtime, not a hermetic sandbox.',
      flags: ['target', 'timeout', 'env', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capsule verify ./run.capsule.json --json',
          description: 'Fail a CI gate when recorded stdout/stderr differs.',
        },
      ],
    },
    {
      id: 'capsule-verify-suite',
      topLevel: 'capsule',
      invocation:
        'lingua capsule verify-suite <suite> [--root <directory>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]',
      summary: 'Serially verify current files against independent Capsule baselines.',
      description:
        'Suite v1 allows 20 cases and 4 MiB, relative in-root targets and a five-minute total execution budget. Opening or importing a suite never executes it.',
      flags: ['root', 'timeout', 'env', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capsule verify-suite ./regression.lingua-suite.json --root . --json',
          description: 'Check current saved files, without updating expectations.',
        },
      ],
    },
    {
      id: 'capsule-diff',
      topLevel: 'capsule',
      invocation:
        'lingua capsule diff <baseline> [<candidate> | --target <file>] [--max-bytes <bytes>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]',
      summary: 'Show a redacted, byte-bounded unified diff against a baseline Capsule.',
      description:
        'Compares two validated Run Capsules without executing, or runs --target against the baseline. Matching exits 0, drift exits 5, and incomplete evidence exits 6.',
      flags: ['target', 'max-bytes', 'timeout', 'env', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capsule diff ./baseline.capsule.json --target ./main.js --json',
          description: 'Locate the first diverging line and bounded hunks.',
        },
      ],
    },
    {
      id: 'repro-pack',
      topLevel: 'repro',
      invocation:
        'lingua repro pack <capsule> --entry <path> [--file <path> ...] [--root <directory>] [--node <major>]',
      summary: 'Wrap a JavaScript Run Capsule and chosen files into a reproduction envelope.',
      description:
        'Experimental. Prints the envelope to stdout with a deny-network request; nothing is executed. Files are read relative to --root.',
      flags: ['entry', 'file', 'root', 'node', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command:
            'lingua repro pack ./run.capsule.json --entry main.mjs --file lib/sum.mjs > repro.json',
          description: 'Pack a capsule and one helper module.',
        },
      ],
    },
    {
      id: 'repro-review',
      topLevel: 'repro',
      invocation: 'lingua repro review <envelope> [--json] [--quiet]',
      summary: 'Show what a reproduction asks for and the token that approves it.',
      description:
        'Experimental. Verifies every file hash, narrows the request to the local ceiling and reports which required controls this host can enforce. Nothing is executed.',
      flags: ['json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua repro review ./repro.json',
          description: 'Review an envelope before approving it.',
        },
      ],
    },
    {
      id: 'repro-run',
      topLevel: 'repro',
      invocation: 'lingua repro run <envelope> --approve <token> [--json] [--quiet]',
      summary: 'Run an approved reproduction inside a containment backend, or refuse.',
      description:
        'Experimental. Runs the reviewed bytes under macOS Seatbelt and compares the output with the capsule; refuses before launch on a stale approval, a missing backend or runtime, or an unenforced control. --json prints the receipt.',
      flags: ['approve', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua repro run ./repro.json --approve <token> --json',
          description: 'Get the receipt for an approved reproduction.',
        },
      ],
    },
    {
      id: 'run',
      topLevel: 'run',
      invocation:
        'lingua run <file-or-directory> [--stdin <file>] [--timeout <ms>] [--env NAME=value ...] [--save-capsule <file>] [--json] [--quiet] [-- args...]',
      summary: 'Run a source file or conventional project root.',
      description:
        'Executes trusted code with installed host toolchains, bounded output, a parent-owned timeout, and no shell interpolation.',
      flags: ['stdin', 'timeout', 'env', 'save-capsule', 'json', 'quiet', 'color', 'separator', 'help'],
      examples: [
        {
          command: 'lingua run ./script.py --stdin input.txt -- --verbose',
          description: 'Run Python with file-backed stdin and a forwarded argument.',
        },
        {
          command: 'lingua run ./my-project --timeout 60000',
          description: 'Detect and run a conventional project root.',
        },
      ],
    },
    {
      id: 'list-utilities',
      topLevel: 'list',
      invocation: 'lingua list utilities [--json] [--quiet]',
      summary: 'Discover utility ids, input kinds, output kinds, and options.',
      description:
        'Prints the live utility registry so people and scripts do not need to guess adapter names or supported options.',
      flags: ['json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua list utilities --json',
          description: 'Inspect the registry from a script.',
        },
      ],
    },
    {
      id: 'completion',
      topLevel: 'completion',
      invocation: 'lingua completion [bash|zsh|fish|install] [--yes] [--dry-run]',
      summary: 'Install completions interactively or print one shell script.',
      description:
        'With no target or with install, detects Bash, Zsh, and Fish, shows the target files, and asks before writing. A shell target prints deterministic network-free source.',
      flags: ['yes', 'dry-run', 'color', 'help'],
      examples: [
        {
          command: 'lingua completion',
          description: 'Detect supported shells and offer to install their completions.',
        },
        {
          command: 'lingua completion install --yes',
          description: 'Install every detected completion without prompting.',
        },
      ],
    },
    {
      id: 'capabilities',
      topLevel: 'capabilities',
      invocation: 'lingua capabilities [--json] [--quiet]',
      summary: 'Report detected local runtimes, CLI commands, and Desktop MCP availability.',
      description:
        'Probes supported host toolchains without shell interpolation and checks whether Lingua Desktop Local MCP is active without exposing tokens or endpoints.',
      flags: ['json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua capabilities --json',
          description: 'Inspect available runtimes and Desktop MCP status before running code.',
        },
      ],
    },
    {
      id: 'mcp',
      topLevel: 'mcp',
      invocation: 'lingua mcp [--session-file <path>]',
      summary: 'Bridge stdio MCP clients to the active Lingua Desktop Local MCP session.',
      description:
        'Reads newline-delimited JSON-RPC from stdin and forwards to Lingua Desktop, rediscovering rotated ports and tokens cleanly without reconfiguring clients.',
      flags: ['session-file', 'help'],
      examples: [
        {
          command: 'lingua mcp',
          description: 'Start the stdio MCP adapter for Claude Code, Codex, Cursor, or Antigravity.',
        },
      ],
    },
    {
      id: 'open',
      topLevel: 'open',
      invocation: 'lingua open <path> [--dry-run] [--json] [--quiet]',
      summary: 'Hand a local file, directory, or Run Capsule off to Lingua Desktop.',
      description:
        'Classifies the target without executing it and opens a lingua:// deep link. Desktop still enforces its own approval list for files and projects.',
      flags: ['dry-run', 'json', 'quiet', 'color', 'help'],
      examples: [
        {
          command: 'lingua open ./baseline.capsule.json --dry-run --json',
          description: 'Preview the Desktop handoff classification without launching the app.',
        },
      ],
    },
  ] satisfies ReadonlyArray<CliHelpCommand>,
  flags: [
    {
      id: 'target',
      syntax: '--target <file>',
      summary: 'Execute an explicit current relative file instead of captured source.',
      commands: ['capsule-verify', 'capsule-diff'],
    },
    {
      id: 'save-capsule',
      syntax: '--save-capsule <file>',
      summary: 'Save the completed single-file run as a redacted Run Capsule JSON baseline.',
      commands: ['run'],
    },
    {
      id: 'max-bytes',
      syntax: '--max-bytes <bytes>',
      summary: 'Cap emitted capsule diff hunk bytes (256–1048576; default 16384).',
      commands: ['capsule-diff'],
    },
    {
      id: 'root',
      syntax: '--root <directory>',
      summary: 'Resolve suite targets or packed files inside this directory; defaults to cwd.',
      commands: ['capsule-verify-suite', 'repro-pack'],
    },
    {
      id: 'entry',
      syntax: '--entry <path>',
      summary: 'Relative .mjs or .cjs path the capsule source is staged at.',
      commands: ['repro-pack'],
    },
    {
      id: 'file',
      syntax: '--file <path>',
      summary: 'Repeat to add a supplemental file, relative to --root.',
      commands: ['repro-pack'],
    },
    {
      id: 'node',
      syntax: '--node <major>',
      summary: 'Node.js major the reproduction requests; defaults to the current one.',
      commands: ['repro-pack'],
    },
    {
      id: 'approve',
      syntax: '--approve <token>',
      summary: 'Approval token printed by lingua repro review.',
      commands: ['repro-run'],
    },
    {
      id: 'input',
      syntax: '--input <file>',
      summary: 'Read utility input from a file instead of stdin.',
      commands: ['utility'],
    },
    {
      id: 'stdin',
      syntax: '--stdin <file>',
      summary: 'Forward a file as program stdin.',
      commands: ['run'],
    },
    {
      id: 'timeout',
      syntax: '--timeout <ms>',
      summary: 'Stop run, replay, or HTTP execution after 100–300000 ms.',
      commands: ['run', 'http-run', 'capsule-replay', 'capsule-verify', 'capsule-verify-suite', 'capsule-diff'],
    },
    {
      id: 'env',
      syntax: '--env <NAME=value|file>',
      summary:
        'Repeat NAME=value for child-process runs, or pass an exported environment JSON file to http run.',
      commands: ['run', 'http-run', 'capsule-replay', 'capsule-verify', 'capsule-verify-suite', 'capsule-diff'],
    },
    {
      id: 'var-from-env',
      syntax: '--var-from-env <NAME>',
      summary: 'Repeat to bind a secret variable from process.env without placing values in argv.',
      commands: ['http-run'],
    },
    {
      id: 'max-body',
      syntax: '--max-body <bytes>',
      summary: 'Cap emitted HTTP response body bytes (0–4194304; default 65536).',
      commands: ['http-run'],
    },
    {
      id: 'allow-private-hosts',
      syntax: '--allow-private-hosts',
      summary: 'Allow non-loopback private, link-local, or cloud metadata hosts in http run.',
      commands: ['http-run'],
    },
    {
      id: 'option',
      syntax: '--option key=value',
      summary: 'Repeat to pass an adapter option.',
      commands: ['utility'],
    },
    {
      id: 'session-file',
      syntax: '--session-file <path>',
      summary: 'Override the Desktop Local MCP session descriptor path.',
      commands: ['mcp'],
    },
    {
      id: 'json',
      syntax: '--json',
      summary: 'Emit a stable structured JSON body instead of plain text.',
      commands: [
        'utility',
        'project-check',
        'http-run',
        'capsule-validate',
        'capsule-replay',
        'capsule-verify',
        'capsule-verify-suite',
        'capsule-diff',
        'repro-pack',
        'repro-review',
        'repro-run',
        'run',
        'list-utilities',
        'capabilities',
        'open',
      ],
    },
    {
      id: 'quiet',
      syntax: '--quiet',
      summary: 'Suppress Lingua diagnostics while preserving command output.',
      commands: [
        'utility',
        'project-check',
        'http-run',
        'capsule-validate',
        'capsule-replay',
        'capsule-verify',
        'capsule-verify-suite',
        'capsule-diff',
        'repro-pack',
        'repro-review',
        'repro-run',
        'run',
        'list-utilities',
        'capabilities',
        'open',
      ],
    },
    {
      id: 'yes',
      syntax: '--yes',
      summary: 'Approve detected shell-completion changes without prompting.',
      commands: ['completion'],
    },
    {
      id: 'dry-run',
      syntax: '--dry-run',
      summary: 'Show the planned action without writing files or launching Lingua Desktop.',
      commands: ['completion', 'open'],
    },
    {
      id: 'color',
      syntax: '--color <auto|always|never>',
      summary: 'Control diagnostic color. The default is auto.',
      commands: [
        'utility',
        'project-check',
        'http-run',
        'capsule-validate',
        'capsule-replay',
        'capsule-verify',
        'capsule-verify-suite',
        'capsule-diff',
        'repro-pack',
        'repro-review',
        'repro-run',
        'run',
        'list-utilities',
        'completion',
        'capabilities',
        'open',
      ],
    },
    {
      id: 'separator',
      syntax: '--',
      summary: 'Forward every remaining token to the executed program unchanged.',
      commands: ['run'],
    },
    {
      id: 'help',
      syntax: '--help, -h',
      summary: 'Show help.',
      commands: [
        'utility',
        'project-check',
        'http-run',
        'capsule-validate',
        'capsule-replay',
        'capsule-verify',
        'capsule-verify-suite',
        'capsule-diff',
        'repro-pack',
        'repro-review',
        'repro-run',
        'run',
        'list-utilities',
        'completion',
        'capabilities',
        'mcp',
        'open',
      ],
    },
    { id: 'version', syntax: '--version, -v', summary: 'Print the CLI version.', commands: [] },
  ] satisfies ReadonlyArray<CliHelpFlag>,
  exitCodes: [
    { code: 0, name: 'ok', summary: 'Command completed successfully.' },
    { code: 1, name: 'userInputError', summary: 'Arguments, input, file, or shape are invalid.' },
    {
      code: 2,
      name: 'runtimeError',
      summary: 'Execution failed, timed out, stopped, or exited non-zero.',
    },
    {
      code: 3,
      name: 'unsupportedCapability',
      summary: 'Runtime, mode, toolchain, output, or private-host target is unsupported or blocked.',
    },
    { code: 4, name: 'internal', summary: 'An unexpected exception reached the CLI boundary.' },
    {
      code: 5,
      name: 'verificationFailed',
      summary: 'Strict verification detected output drift or an HTTP assertion failed.',
    },
    {
      code: 6,
      name: 'verificationInconclusive',
      summary: 'Strict verification could not establish complete evidence.',
    },
  ] satisfies ReadonlyArray<CliHelpExitCode>,
} as const;

function pad(value: string, width: number): string {
  return value.padEnd(width, ' ');
}

export function renderCliHelpText(): string {
  const usage = CLI_HELP_CATALOG.commands.map(command => `  ${command.invocation}`).join('\n');
  const commands = CLI_HELP_CATALOG.commands
    .map(command => `  ${pad(command.id.replace('-', ' '), 18)} ${command.summary}`)
    .join('\n');
  const flags = CLI_HELP_CATALOG.flags
    .map(flag => `  ${pad(flag.syntax, 30)} ${flag.summary}`)
    .join('\n');
  const exitCodes = CLI_HELP_CATALOG.exitCodes
    .map(exitCode => `  ${exitCode.code}  ${exitCode.summary}`)
    .join('\n');
  const examples = CLI_HELP_CATALOG.commands
    .flatMap(command => command.examples.slice(0, 1))
    .map(example => `  ${example.command}`)
    .join('\n');

  return `${CLI_HELP_CATALOG.title}\n\nUsage:\n${usage}\n  lingua --version\n  lingua --help\n\nCommands:\n${commands}\n\nFlags:\n${flags}\n\nExit codes:\n${exitCodes}\n\nExamples:\n${examples}\n`;
}
