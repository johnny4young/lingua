// SPDX-License-Identifier: MIT
/** Deterministic, network-free shell completion generators. */

import { UTILITY_ADAPTER_IDS } from '../shared/utilities/types';
import {
  CLI_COLOR_MODES,
  CLI_COMPLETION_TARGETS,
  CLI_TOP_LEVEL_COMMANDS,
  type CliCompletionShell,
} from './commandModel';
import { CLI_COMMAND_FLAGS } from './commandSpec';

const commandWords = CLI_TOP_LEVEL_COMMANDS.join(' ');
const commandPattern = CLI_TOP_LEVEL_COMMANDS.join('|');
const colorWords = CLI_COLOR_MODES.join(' ');
const shellWords = CLI_COMPLETION_TARGETS.join(' ');
const utilityWords = [...UTILITY_ADAPTER_IDS].sort().join(' ');

export function renderCompletion(shell: CliCompletionShell): string {
  switch (shell) {
    case 'bash':
      return renderBashCompletion();
    case 'zsh':
      return renderZshCompletion();
    case 'fish':
      return renderFishCompletion();
  }
}

function renderBashCompletion(): string {
  return `# lingua bash completion
_lingua() {
  local cur prev command command_index index relative word
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev=""
  if (( COMP_CWORD > 0 )); then
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
  fi
  command=""
  command_index=0
  for (( index=1; index<COMP_CWORD; index++ )); do
    word="\${COMP_WORDS[index]}"
    case "$word" in
      --color)
        (( index++ ))
        ;;
      --color=*)
        ;;
      ${commandPattern})
        command="$word"
        command_index=$index
        break
        ;;
    esac
  done

  case "$cur" in
    --color=*)
      local value="\${cur#--color=}"
      COMPREPLY=( $(compgen -W "${colorWords}" -- "$value") )
      COMPREPLY=( "\${COMPREPLY[@]/#/--color=}" )
      return
      ;;
  esac

  case "$prev" in
    --color)
      COMPREPLY=( $(compgen -W "${colorWords}" -- "$cur") )
      return
      ;;
    --input|--stdin|--target|--root|--file|--session-file|--save-capsule)
      compopt -o filenames 2>/dev/null || true
      COMPREPLY=( $(compgen -f -- "$cur") )
      return
      ;;
    --timeout|--entry|--node|--approve|--max-body|--max-bytes|--var-from-env)
      return
      ;;
    --env|--option)
      return
      ;;
  esac

  if [[ -z "$command" ]]; then
    COMPREPLY=( $(compgen -W "${commandWords} --help --version --color" -- "$cur") )
    return
  fi

  case "$command" in
    utility)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "${utilityWords}" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.utility.join(' ')}" -- "$cur") )
      fi
      ;;
    run)
      if [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.run.join(' ')}" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
    project)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "check" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS['project-check'].join(' ')}" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -d -- "$cur") )
      fi
      ;;
    http)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "run" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS['http-run'].join(' ')}" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
    capsule)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "validate replay verify verify-suite diff" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        local flags="${CLI_COMMAND_FLAGS['capsule-validate'].join(' ')}"
        case "\${COMP_WORDS[command_index+1]}" in
          replay) flags="${CLI_COMMAND_FLAGS['capsule-replay'].join(' ')}" ;;
          verify) flags="${CLI_COMMAND_FLAGS['capsule-verify'].join(' ')}" ;;
          verify-suite) flags="${CLI_COMMAND_FLAGS['capsule-verify-suite'].join(' ')}" ;;
          diff) flags="${CLI_COMMAND_FLAGS['capsule-diff'].join(' ')}" ;;
        esac
        COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
    repro)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "pack review run" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        local flags="${CLI_COMMAND_FLAGS['repro-review'].join(' ')}"
        case "\${COMP_WORDS[command_index+1]}" in
          pack) flags="${CLI_COMMAND_FLAGS['repro-pack'].join(' ')}" ;;
          run) flags="${CLI_COMMAND_FLAGS['repro-run'].join(' ')}" ;;
        esac
        COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
    list)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "utilities" -- "$cur") )
      else
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS['list-utilities'].join(' ')}" -- "$cur") )
      fi
      ;;
    completion)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "${shellWords}" -- "$cur") )
      else
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.completion.join(' ')}" -- "$cur") )
      fi
      ;;
    capabilities)
      COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.capabilities.join(' ')}" -- "$cur") )
      ;;
    mcp)
      COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.mcp.join(' ')}" -- "$cur") )
      ;;
    open)
      if [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "${CLI_COMMAND_FLAGS.open.join(' ')}" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
  esac
}
complete -F _lingua lingua
`;
}

function renderZshCompletion(): string {
  return `#compdef lingua
# lingua zsh completion
_lingua() {
  local context state state_descr line
  typeset -A opt_args
  local -a commands utilities color_modes completion_targets capsule_flags repro_flags
  local command_index index
  commands=(
    'utility:Run a shared utility adapter'
    'run:Execute a source file or project root'
    'project:Validate committed .lingua/ project artifacts'
    'http:Run committed .lingua/http/ contracts'
    'capsule:Validate or replay a Run Capsule'
    'repro:Pack, review or run a permissioned reproduction'
    'list:List available capabilities'
    'completion:Generate a shell completion script'
    'capabilities:Report detected local runtimes and Desktop MCP status'
    'mcp:Bridge stdio MCP clients to Lingua Desktop'
    'open:Hand a file, directory, or Run Capsule to Lingua Desktop'
  )
  utilities=(${utilityWords})
  color_modes=(${colorWords})
  completion_targets=(${shellWords})

  _arguments -C \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '(-v --version)'{-v,--version}'[Print the CLI version]' \\
    '--color=[Control diagnostic color]:mode:(auto always never)' \\
    '1:command:->command' \\
    '*::argument:->arguments'

  case "$state" in
    command)
      _describe -t commands 'lingua command' commands
      ;;
    arguments)
      command_index=0
      for (( index=2; index<CURRENT; index++ )); do
        case "\${words[index]}" in
          --color)
            (( index++ ))
            ;;
          --color=*)
            ;;
          ${commandPattern})
            command_index=$index
            break
          ;;
        esac
      done
      if (( command_index == 0 )); then
        return 0
      fi
      words=("\${(@)words[$command_index,-1]}")
      (( CURRENT -= command_index - 1 ))
      case "\${words[1]}" in
        utility)
          if (( CURRENT == 2 )); then
            _describe -t utilities 'utility' utilities
          else
            _arguments \\
              '--input=[Read input from a file]:file:_files' \\
              '*--option=[Pass an adapter key=value option]:option:' \\
              '--json[Emit structured JSON]' \\
              '--quiet[Suppress Lingua diagnostics]' \\
              '--color=[Control diagnostic color]:mode:(auto always never)' \\
              '(-h --help)'{-h,--help}'[Show help]'
          fi
          ;;
        run)
          _arguments \\
            '1:source file or project:_files' \\
            '--stdin=[Forward a file as program stdin]:file:_files' \\
            '--save-capsule=[Save the run as a redacted Run Capsule JSON file]:file:_files' \\
            '--timeout=[Set wall-clock timeout in milliseconds]:milliseconds:' \\
            '*--env=[Add an explicit NAME=value environment entry]:environment:' \\
            '--json[Emit structured JSON]' \\
            '--quiet[Suppress Lingua diagnostics]' \\
            '--color=[Control diagnostic color]:mode:(auto always never)' \\
            '(-h --help)'{-h,--help}'[Show help]' \\
            '*::program argument:'
          ;;
        project)
          if (( CURRENT == 2 )); then
            _values 'project action' check
          else
            _arguments \\
              '2:project directory:_files -/' \\
              '--json[Emit structured JSON]' \\
              '--quiet[Suppress Lingua diagnostics]' \\
              '--color=[Control diagnostic color]:mode:(auto always never)' \\
              '(-h --help)'{-h,--help}'[Show help]'
          fi
          ;;
        http)
          if (( CURRENT == 2 )); then
            _values 'http action' run
          else
            _arguments \\
              '--env=[Exported environment JSON file]:file:_files' \\
              '*--var-from-env=[Bind secret variable from process.env]:name:' \\
              '--timeout=[Set request timeout in milliseconds]:milliseconds:' \\
              '--max-body=[Cap emitted response body bytes]:bytes:' \\
              '--allow-private-hosts[Allow non-loopback private or metadata hosts]' \\
              '--json[Emit structured JSON]' \\
              '--quiet[Suppress Lingua diagnostics]' \\
              '--color=[Control diagnostic color]:mode:(auto always never)' \\
              '(-h --help)'{-h,--help}'[Show help]' \\
              '*:http request file:_files'
          fi
          ;;
        capsule)
          if (( CURRENT == 2 )); then
            _values 'capsule action' validate replay verify verify-suite diff
          else
            capsule_flags=()
            case "\${words[2]}" in
              replay) capsule_flags=(
                '--timeout=[Set per-case execution timeout in milliseconds]:milliseconds:'
                '*--env=[Add an explicit NAME=value environment entry]:environment:'
              ) ;;
              verify) capsule_flags=(
                '--target=[Current relative source file]:file:_files'
                '--timeout=[Set per-case execution timeout in milliseconds]:milliseconds:'
                '*--env=[Add an explicit NAME=value environment entry]:environment:'
              ) ;;
              verify-suite) capsule_flags=(
                '--root=[Suite target root]:directory:_files -/'
                '--timeout=[Set per-case execution timeout in milliseconds]:milliseconds:'
                '*--env=[Add an explicit NAME=value environment entry]:environment:'
              ) ;;
              diff) capsule_flags=(
                '--target=[Current relative source file]:file:_files'
                '--max-bytes=[Cap emitted diff hunk bytes]:bytes:'
                '--timeout=[Set execution timeout in milliseconds]:milliseconds:'
                '*--env=[Add an explicit NAME=value environment entry]:environment:'
              ) ;;
            esac
            _arguments \\
              '2:capsule file:_files' \\
              "\${capsule_flags[@]}" \\
              '--json[Emit structured JSON]' \\
              '--quiet[Suppress Lingua diagnostics]' \\
              '--color=[Control diagnostic color]:mode:(auto always never)' \\
              '(-h --help)'{-h,--help}'[Show help]'
          fi
          ;;
        repro)
          if (( CURRENT == 2 )); then
            _values 'repro action' pack review run
          else
            repro_flags=()
            case "\${words[2]}" in
              pack) repro_flags=(
                '--entry=[Relative .mjs or .cjs entry path]:path:'
                '*--file=[Supplemental file relative to --root]:file:_files'
                '--root=[Directory packed files are read from]:directory:_files -/'
                '--node=[Requested Node.js major]:major:'
              ) ;;
              run) repro_flags=('--approve=[Approval token from lingua repro review]:token:') ;;
            esac
            _arguments \\
              '2:file:_files' \\
              "\${repro_flags[@]}" \\
              '--json[Emit structured JSON]' \\
              '--quiet[Suppress Lingua diagnostics]' \\
              '--color=[Control diagnostic color]:mode:(auto always never)' \\
              '(-h --help)'{-h,--help}'[Show help]'
          fi
          ;;
        list)
          _values 'list target' utilities
          ;;
        completion)
          _arguments \
            '1:completion target:(bash zsh fish install)' \
            '--yes[Install without an interactive confirmation]' \
            '--dry-run[Show detected shells and target files without writing]' \
            '--color=[Control diagnostic color]:mode:(auto always never)' \
            '(-h --help)'{-h,--help}'[Show help]'
          ;;
        capabilities)
          _arguments \
            '--json[Emit structured JSON]' \
            '--quiet[Suppress Lingua diagnostics]' \
            '--color=[Control diagnostic color]:mode:(auto always never)' \
            '(-h --help)'{-h,--help}'[Show help]'
          ;;
        mcp)
          _arguments \
            '--session-file=[Override the Desktop Local MCP session descriptor path]:file:_files' \
            '(-h --help)'{-h,--help}'[Show help]'
          ;;
        open)
          _arguments \
            '1:path:_files' \
            '--dry-run[Show the planned handoff without launching Lingua Desktop]' \
            '--json[Emit structured JSON]' \
            '--quiet[Suppress Lingua diagnostics]' \
            '--color=[Control diagnostic color]:mode:(auto always never)' \
            '(-h --help)'{-h,--help}'[Show help]'
          ;;
      esac
      ;;
  esac
}
if (( $+functions[compdef] )); then
  compdef _lingua lingua
fi
`;
}

function renderFishCompletion(): string {
  const utilityLines = [...UTILITY_ADAPTER_IDS]
    .sort()
    .map(id => `complete -c lingua -n '__fish_lingua_needs_first_argument utility' -a '${id}'`)
    .join('\n');
  return `# lingua fish completion
function __fish_lingua_needs_command
    set -l command_index (__fish_lingua_command_index)
    test -z "$command_index"
end

function __fish_lingua_command_index
    set -l tokens (commandline -opc)
    set -l skip_next 0
    for index in (seq 2 (count $tokens))
        set -l token $tokens[$index]
        if test $skip_next -eq 1
            set skip_next 0
            continue
        end
        switch $token
            case --color
                set skip_next 1
            case '--color=*' --json --quiet --help -h --version -v
                continue
            case ${commandWords}
                echo $index
                return 0
        end
    end
    return 1
end

function __fish_lingua_using_command
    set -l tokens (commandline -opc)
    set -l command_index (__fish_lingua_command_index)
    test -n "$command_index"; and test "$tokens[$command_index]" = "$argv[1]"
end

function __fish_lingua_using_capsule_action
    set -l tokens (commandline -opc)
    set -l command_index (__fish_lingua_command_index)
    test -n "$command_index"; or return 1
    set -l action_index (math $command_index + 1)
    test "$tokens[$command_index]" = capsule; and test "$tokens[$action_index]" = "$argv[1]"
end

function __fish_lingua_using_repro_action
    set -l tokens (commandline -opc)
    set -l command_index (__fish_lingua_command_index)
    test -n "$command_index"; or return 1
    set -l action_index (math $command_index + 1)
    test "$tokens[$command_index]" = repro; and test "$tokens[$action_index]" = "$argv[1]"
end

function __fish_lingua_using_http_action
    set -l tokens (commandline -opc)
    set -l command_index (__fish_lingua_command_index)
    test -n "$command_index"; or return 1
    set -l action_index (math $command_index + 1)
    test "$tokens[$command_index]" = http; and test "$tokens[$action_index]" = "$argv[1]"
end

function __fish_lingua_needs_first_argument
    set -l tokens (commandline -opc)
    set -l command_index (__fish_lingua_command_index)
    if test -z "$command_index"; or test "$tokens[$command_index]" != "$argv[1]"
        return 1
    end
    set -l skip_next 0
    for index in (seq (math $command_index + 1) (count $tokens))
        set -l token $tokens[$index]
        if test $skip_next -eq 1
            set skip_next 0
            continue
        end
        switch $token
            case --color --input --option --stdin --save-capsule --timeout --env --var-from-env --max-body --max-bytes
                set skip_next 1
            case '--color=*' '--input=*' '--option=*' '--stdin=*' '--save-capsule=*' '--timeout=*' '--env=*' '--var-from-env=*' '--max-body=*' '--max-bytes=*' --json --quiet --help -h --allow-private-hosts
                continue
            case '*'
                return 1
        end
    end
    return 0
end

complete -c lingua -f -n __fish_lingua_needs_command -a 'utility' -d 'Run a shared utility adapter'
complete -c lingua -f -n __fish_lingua_needs_command -a 'run' -d 'Execute a source file or project root'
complete -c lingua -f -n __fish_lingua_needs_command -a 'project' -d 'Validate committed .lingua/ project artifacts'
complete -c lingua -f -n __fish_lingua_needs_command -a 'http' -d 'Run committed .lingua/http/ contracts'
complete -c lingua -f -n __fish_lingua_needs_command -a 'capsule' -d 'Validate or replay a Run Capsule'
complete -c lingua -f -n __fish_lingua_needs_command -a 'repro' -d 'Pack, review or run a permissioned reproduction'
complete -c lingua -f -n __fish_lingua_needs_command -a 'list' -d 'List available capabilities'
complete -c lingua -f -n __fish_lingua_needs_command -a 'completion' -d 'Generate a shell completion script'
complete -c lingua -f -n __fish_lingua_needs_command -a 'capabilities' -d 'Report local runtimes and Desktop MCP status'
complete -c lingua -f -n __fish_lingua_needs_command -a 'mcp' -d 'Bridge stdio MCP clients to Lingua Desktop'
complete -c lingua -f -n __fish_lingua_needs_command -a 'open' -d 'Hand a file, directory, or Run Capsule to Lingua Desktop'

complete -c lingua -l help -s h -d 'Show help'
complete -c lingua -l version -s v -d 'Print the CLI version'
complete -c lingua -l color -r -f -a '${colorWords}' -d 'Control diagnostic color'
complete -c lingua -l json -d 'Emit structured JSON'
complete -c lingua -l quiet -d 'Suppress Lingua diagnostics'

${utilityLines}
complete -c lingua -n '__fish_lingua_using_command utility' -l input -r -F -d 'Read input from a file'
complete -c lingua -n '__fish_lingua_using_command utility' -l option -r -d 'Pass an adapter key=value option'

complete -c lingua -n '__fish_lingua_using_command run' -l stdin -r -F -d 'Forward a file as program stdin'
complete -c lingua -n '__fish_lingua_using_command run' -l save-capsule -r -F -d 'Save the run as a redacted Run Capsule JSON file'
complete -c lingua -n '__fish_lingua_using_command run' -l timeout -r -d 'Set wall-clock timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_command run' -l env -r -d 'Add an explicit NAME=value environment entry'

complete -c lingua -n '__fish_lingua_needs_first_argument project' -a 'check'

complete -c lingua -n '__fish_lingua_needs_first_argument http' -a 'run'
complete -c lingua -n '__fish_lingua_using_http_action run' -l env -r -F -d 'Exported environment JSON file'
complete -c lingua -n '__fish_lingua_using_http_action run' -l var-from-env -r -d 'Bind secret variable from process.env'
complete -c lingua -n '__fish_lingua_using_http_action run' -l timeout -r -d 'Set request timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_http_action run' -l max-body -r -d 'Cap emitted response body bytes'
complete -c lingua -n '__fish_lingua_using_http_action run' -l allow-private-hosts -d 'Allow non-loopback private or metadata hosts'

complete -c lingua -n '__fish_lingua_needs_first_argument capsule' -a 'validate replay verify verify-suite diff'
complete -c lingua -n '__fish_lingua_using_capsule_action verify; or __fish_lingua_using_capsule_action diff' -l target -r -d 'Current relative source file'
complete -c lingua -n '__fish_lingua_using_capsule_action diff' -l max-bytes -r -d 'Cap emitted diff hunk bytes'
complete -c lingua -n '__fish_lingua_using_capsule_action verify-suite' -l root -r -d 'Suite target root'
complete -c lingua -n '__fish_lingua_using_capsule_action replay; or __fish_lingua_using_capsule_action verify; or __fish_lingua_using_capsule_action verify-suite; or __fish_lingua_using_capsule_action diff' -l timeout -r -d 'Set per-case execution timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_capsule_action replay; or __fish_lingua_using_capsule_action verify; or __fish_lingua_using_capsule_action verify-suite; or __fish_lingua_using_capsule_action diff' -l env -r -d 'Add an explicit NAME=value environment entry'

complete -c lingua -n '__fish_lingua_needs_first_argument repro' -a 'pack review run'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l entry -r -d 'Relative .mjs or .cjs entry path'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l file -r -F -d 'Supplemental file relative to --root'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l root -r -d 'Directory packed files are read from'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l node -r -d 'Requested Node.js major'
complete -c lingua -n '__fish_lingua_using_repro_action run' -l approve -r -d 'Approval token from lingua repro review'

complete -c lingua -n '__fish_lingua_needs_first_argument list' -a 'utilities'
complete -c lingua -n '__fish_lingua_needs_first_argument completion' -a '${shellWords}'
complete -c lingua -n '__fish_lingua_using_command completion' -l yes -d 'Install without interactive confirmation'
complete -c lingua -n '__fish_lingua_using_command completion' -l dry-run -d 'Show the install plan without writing files'

complete -c lingua -n '__fish_lingua_using_command mcp' -l session-file -r -F -d 'Override the Desktop Local MCP session file'
complete -c lingua -n '__fish_lingua_using_command open' -l dry-run -d 'Show the planned handoff without launching Lingua Desktop'
`;
}
