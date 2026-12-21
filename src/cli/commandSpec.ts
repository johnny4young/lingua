// SPDX-License-Identifier: MIT
/**
 * Single declarative command/flag table shared by argv parsing and shell completions.
 * Keeps `parseArgs.ts` and `completion.ts` locked in sync so completions can never
 * suggest a flag that the parser rejects.
 */

export const CLI_GLOBAL_FLAGS = ['--json', '--quiet', '--color', '--help'] as const;

export const CLI_COMMAND_FLAGS = {
  utility: ['--input', '--option', ...CLI_GLOBAL_FLAGS],
  run: ['--stdin', '--timeout', '--env', '--save-capsule', ...CLI_GLOBAL_FLAGS, '--'],
  'project-check': [...CLI_GLOBAL_FLAGS],
  'http-run': [
    '--env',
    '--var-from-env',
    '--timeout',
    '--max-body',
    '--allow-private-hosts',
    ...CLI_GLOBAL_FLAGS,
  ],
  'capsule-validate': [...CLI_GLOBAL_FLAGS],
  'capsule-replay': ['--timeout', '--env', ...CLI_GLOBAL_FLAGS],
  'capsule-verify': ['--target', '--timeout', '--env', ...CLI_GLOBAL_FLAGS],
  'capsule-verify-suite': ['--root', '--timeout', '--env', ...CLI_GLOBAL_FLAGS],
  'capsule-diff': ['--target', '--max-bytes', '--timeout', '--env', ...CLI_GLOBAL_FLAGS],
  'repro-pack': ['--entry', '--file', '--root', '--node', ...CLI_GLOBAL_FLAGS],
  'repro-review': [...CLI_GLOBAL_FLAGS],
  'repro-run': ['--approve', ...CLI_GLOBAL_FLAGS],
  'list-utilities': [...CLI_GLOBAL_FLAGS],
  completion: ['--yes', '--dry-run', '--color', '--help'],
  capabilities: [...CLI_GLOBAL_FLAGS],
  mcp: ['--session-file', '--help'],
  open: ['--dry-run', ...CLI_GLOBAL_FLAGS],
} as const;

export type CliSpecCommand = keyof typeof CLI_COMMAND_FLAGS;

export function allowedFlagsText(command: CliSpecCommand): string {
  return CLI_COMMAND_FLAGS[command].join(', ');
}
