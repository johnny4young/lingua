// SPDX-License-Identifier: MIT

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CLI_TOP_LEVEL_COMMANDS } from '../../src/cli/commandModel';
import { CLI_COMMAND_FLAGS } from '../../src/cli/commandSpec';
import { renderCompletion } from '../../src/cli/completion';
import { UTILITY_ADAPTER_IDS } from '../../src/shared/utilities/types';

describe('shell completions', () => {
  it.each(['bash', 'zsh', 'fish'] as const)('renders deterministic %s output', shell => {
    const first = renderCompletion(shell);
    expect(first).toBe(renderCompletion(shell));
    expect(first.endsWith('\n')).toBe(true);
    expect(first).toContain('completion');
    expect(first).toContain('auto');
    expect(first).toContain('always');
    expect(first).toContain('never');
    expect(first).not.toContain('\u001b[');
  });

  it.each(UTILITY_ADAPTER_IDS)('offers the %s utility', utilityId => {
    expect(renderCompletion('bash')).toContain(utilityId);
    expect(renderCompletion('zsh')).toContain(utilityId);
    expect(renderCompletion('fish')).toContain(utilityId);
  });

  it.each(CLI_TOP_LEVEL_COMMANDS)('offers the %s top-level command in every shell', command => {
    expect(renderCompletion('bash')).toContain(command);
    expect(renderCompletion('zsh')).toContain(command);
    expect(renderCompletion('fish')).toContain(command);
  });

  it('passes bash syntax validation', () => {
    const result = spawnSync('bash', ['-n'], {
      input: renderCompletion('bash'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it('completes commands and utilities after a global color option in bash', () => {
    const script = `${renderCompletion('bash')}
COMP_WORDS=(lingua --color always utility json-f)
COMP_CWORD=4
_lingua
printf '%s\\n' "\${COMPREPLY[@]}"
`;
    const result = spawnSync('bash', [], { input: script, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('json-format');
  });

  it.each([
    [['lingua', 'repro', 'pa'], 'pack'],
    [['lingua', 'repro', 'pack', '--en'], '--entry'],
    [['lingua', 'repro', 'run', '--ap'], '--approve'],
  ])('completes %j in bash', (words, expected) => {
    const script = `${renderCompletion('bash')}
COMP_WORDS=(${words.join(' ')})
COMP_CWORD=${words.length - 1}
_lingua
printf '%s\\n' "\${COMPREPLY[@]}"
`;
    const result = spawnSync('bash', [], { input: script, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(expected);
  });

  it('passes zsh syntax validation when zsh is installed', () => {
    const available = spawnSync('zsh', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!available) return;
    const result = spawnSync('zsh', ['-n'], {
      input: renderCompletion('zsh'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it('passes fish syntax validation when fish is installed', () => {
    const available = spawnSync('fish', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!available) return;
    const result = spawnSync('fish', ['--no-config', '--no-execute'], {
      input: renderCompletion('fish'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
  it.each(['verify', 'verify-suite', 'validate', 'replay'])(
    'scopes current-target flags for %s in bash',
    action => {
      const script = `${renderCompletion('bash')}
COMP_WORDS=(lingua capsule ${action} baseline.json --)
COMP_CWORD=4
_lingua
printf '%s\\n' "\${COMPREPLY[@]}"
`;
      const result = spawnSync('bash', [], { input: script, encoding: 'utf8' });
      expect(result.status).toBe(0);
      const flags = result.stdout.trim().split('\n');
      expect(flags.includes('--target')).toBe(action === 'verify');
      expect(flags.includes('--root')).toBe(action === 'verify-suite');
      expect(flags.includes('--timeout')).toBe(action !== 'validate');
      expect(flags.includes('--env')).toBe(action !== 'validate');
    }
  );

  it.each([
    ['utility', ['lingua', 'utility', 'json-format']],
    ['run', ['lingua', 'run', 'main.js']],
    ['capsule-validate', ['lingua', 'capsule', 'validate', 'a.json']],
    ['capsule-replay', ['lingua', 'capsule', 'replay', 'a.json']],
    ['capsule-verify', ['lingua', 'capsule', 'verify', 'a.json']],
    ['capsule-verify-suite', ['lingua', 'capsule', 'verify-suite', 'dir']],
    ['repro-pack', ['lingua', 'repro', 'pack', 'a.json']],
    ['repro-review', ['lingua', 'repro', 'review', 'e.json']],
    ['repro-run', ['lingua', 'repro', 'run', 'e.json']],
    ['list-utilities', ['lingua', 'list', 'utilities']],
    ['completion', ['lingua', 'completion', 'bash']],
    ['capabilities', ['lingua', 'capabilities']],
    ['open', ['lingua', 'open', 'main.js']],
    ['mcp', ['lingua', 'mcp']],
  ] as const)('offers exactly the %s flags from commandSpec in bash', (command, words) => {
    const script = `${renderCompletion('bash')}
COMP_WORDS=(${[...words, '-'].join(' ')})
COMP_CWORD=${words.length}
_lingua
printf '%s\\n' "\${COMPREPLY[@]}"
`;
    const result = spawnSync('bash', [], { input: script, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n').sort()).toEqual([...CLI_COMMAND_FLAGS[command]].sort());
  });

  it('includes every commandSpec flag across bash, zsh, and fish and scopes validate', () => {
    const bash = renderCompletion('bash');
    const zsh = renderCompletion('zsh');
    const fish = renderCompletion('fish');
    const allFlags = new Set(Object.values(CLI_COMMAND_FLAGS).flat());
    for (const flag of allFlags) {
      expect(bash, `bash missing ${flag}`).toContain(flag);
      expect(zsh, `zsh missing ${flag}`).toContain(flag);
      expect(fish, `fish missing ${flag}`).toContain(flag.replace(/^--/, ''));
    }
    const validateFish = fish
      .split('\n')
      .filter(line => line.includes('__fish_seen_subcommand_from validate'));
    expect(validateFish.join('\n')).not.toContain('-l timeout');
    expect(validateFish.join('\n')).not.toContain('-l env');
  });
});
