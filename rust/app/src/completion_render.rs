//! Deterministic shell completion generators mirroring `src/cli/completion.ts`.

use crate::cli::utility_catalog::sorted_utility_ids;

const COMMAND_WORDS: &str = "utility run project http capsule repro list completion";
const COMMAND_PATTERN: &str = "utility|run|project|http|capsule|repro|list|completion";
const COLOR_WORDS: &str = "auto always never";
const SHELL_WORDS: &str = "bash zsh fish install";

const FLAGS_UTILITY: &str = "--input --option --json --quiet --color --help";
const FLAGS_RUN: &str = "--stdin --timeout --env --json --quiet --color --help --";
const FLAGS_PROJECT_CHECK: &str = "--json --quiet --color --help";
const FLAGS_HTTP_RUN: &str =
    "--env --var-from-env --timeout --max-body --allow-private-hosts --json --quiet --color --help";
const FLAGS_CAPSULE_VALIDATE: &str = "--json --quiet --color --help";
const FLAGS_CAPSULE_REPLAY: &str = "--timeout --env --json --quiet --color --help";
const FLAGS_CAPSULE_VERIFY: &str = "--target --timeout --env --json --quiet --color --help";
const FLAGS_CAPSULE_VERIFY_SUITE: &str = "--root --timeout --env --json --quiet --color --help";
const FLAGS_REPRO_PACK: &str = "--entry --file --root --node --json --quiet --color --help";
const FLAGS_REPRO_REVIEW: &str = "--json --quiet --color --help";
const FLAGS_REPRO_RUN: &str = "--approve --json --quiet --color --help";
const FLAGS_LIST_UTILITIES: &str = "--json --quiet --color --help";
const FLAGS_COMPLETION: &str = "--yes --dry-run --color --help";

pub fn render_completion(shell: &str) -> Option<String> {
    match shell {
        "bash" => Some(render_bash()),
        "zsh" => Some(render_zsh()),
        "fish" => Some(render_fish()),
        _ => None,
    }
}

fn render_bash() -> String {
    let utility_words = sorted_utility_ids().join(" ");
    format!(
        r#"# lingua bash completion
_lingua() {{
  local cur prev command command_index index relative word
  COMPREPLY=()
  cur="${{COMP_WORDS[COMP_CWORD]}}"
  prev=""
  if (( COMP_CWORD > 0 )); then
    prev="${{COMP_WORDS[COMP_CWORD-1]}}"
  fi
  command=""
  command_index=0
  for (( index=1; index<COMP_CWORD; index++ )); do
    word="${{COMP_WORDS[index]}}"
    case "$word" in
      --color)
        (( index++ ))
        ;;
      --color=*)
        ;;
      {COMMAND_PATTERN})
        command="$word"
        command_index=$index
        break
        ;;
    esac
  done

  case "$cur" in
    --color=*)
      local value="${{cur#--color=}}"
      COMPREPLY=( $(compgen -W "{COLOR_WORDS}" -- "$value") )
      COMPREPLY=( "${{COMPREPLY[@]/#/--color=}}" )
      return
      ;;
  esac

  case "$prev" in
    --color)
      COMPREPLY=( $(compgen -W "{COLOR_WORDS}" -- "$cur") )
      return
      ;;
    --input|--stdin|--target|--root|--file)
      compopt -o filenames 2>/dev/null || true
      COMPREPLY=( $(compgen -f -- "$cur") )
      return
      ;;
    --timeout|--entry|--node|--approve|--max-body|--var-from-env)
      return
      ;;
    --env|--option)
      return
      ;;
  esac

  if [[ -z "$command" ]]; then
    COMPREPLY=( $(compgen -W "{COMMAND_WORDS} --help --version --color" -- "$cur") )
    return
  fi

  case "$command" in
    utility)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "{utility_words}" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "{FLAGS_UTILITY}" -- "$cur") )
      fi
      ;;
    run)
      if [[ "$cur" == -* ]]; then
        COMPREPLY=( $(compgen -W "{FLAGS_RUN}" -- "$cur") )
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
        COMPREPLY=( $(compgen -W "{FLAGS_PROJECT_CHECK}" -- "$cur") )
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
        COMPREPLY=( $(compgen -W "{FLAGS_HTTP_RUN}" -- "$cur") )
      else
        compopt -o filenames 2>/dev/null || true
        COMPREPLY=( $(compgen -f -- "$cur") )
      fi
      ;;
    capsule)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "validate replay verify verify-suite" -- "$cur") )
      elif [[ "$cur" == -* ]]; then
        local flags="{FLAGS_CAPSULE_VALIDATE}"
        case "${{COMP_WORDS[command_index+1]}}" in
          replay) flags="{FLAGS_CAPSULE_REPLAY}" ;;
          verify) flags="{FLAGS_CAPSULE_VERIFY}" ;;
          verify-suite) flags="{FLAGS_CAPSULE_VERIFY_SUITE}" ;;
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
        local flags="{FLAGS_REPRO_REVIEW}"
        case "${{COMP_WORDS[command_index+1]}}" in
          pack) flags="{FLAGS_REPRO_PACK}" ;;
          run) flags="{FLAGS_REPRO_RUN}" ;;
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
        COMPREPLY=( $(compgen -W "{FLAGS_LIST_UTILITIES}" -- "$cur") )
      fi
      ;;
    completion)
      relative=$(( COMP_CWORD - command_index ))
      if (( relative == 1 )); then
        COMPREPLY=( $(compgen -W "{SHELL_WORDS}" -- "$cur") )
      else
        COMPREPLY=( $(compgen -W "{FLAGS_COMPLETION}" -- "$cur") )
      fi
      ;;
  esac
}}
complete -F _lingua lingua
"#
    )
}

fn render_zsh() -> String {
    let utility_words = sorted_utility_ids().join(" ");
    format!(
        r#"#compdef lingua
# lingua zsh completion
_lingua() {{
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
  )
  utilities=({utility_words})
  color_modes=({COLOR_WORDS})
  completion_targets=({SHELL_WORDS})

  _arguments -C \
    '(-h --help)'{{-h,--help}}'[Show help]' \
    '(-v --version)'{{-v,--version}}'[Print the CLI version]' \
    '--color=[Control diagnostic color]:mode:(auto always never)' \
    '1:command:->command' \
    '*::argument:->arguments'

  case "$state" in
    command)
      _describe -t commands 'lingua command' commands
      ;;
    arguments)
      command_index=0
      for (( index=2; index<CURRENT; index++ )); do
        case "${{words[index]}}" in
          --color)
            (( index++ ))
            ;;
          --color=*)
            ;;
          {COMMAND_PATTERN})
            command_index=$index
            break
          ;;
        esac
      done
      if (( command_index == 0 )); then
        return 0
      fi
      words=("${{(@)words[$command_index,-1]}}")
      (( CURRENT -= command_index - 1 ))
      case "${{words[1]}}" in
        utility)
          if (( CURRENT == 2 )); then
            _describe -t utilities 'utility' utilities
          else
            _arguments \
              '--input=[Read input from a file]:file:_files' \
              '*--option=[Pass an adapter key=value option]:option:' \
              '--json[Emit structured JSON]' \
              '--quiet[Suppress Lingua diagnostics]' \
              '--color=[Control diagnostic color]:mode:(auto always never)' \
              '(-h --help)'{{-h,--help}}'[Show help]'
          fi
          ;;
        run)
          _arguments \
            '1:source file or project:_files' \
            '--stdin=[Forward a file as program stdin]:file:_files' \
            '--timeout=[Set wall-clock timeout in milliseconds]:milliseconds:' \
            '*--env=[Add an explicit NAME=value environment entry]:environment:' \
            '--json[Emit structured JSON]' \
            '--quiet[Suppress Lingua diagnostics]' \
            '--color=[Control diagnostic color]:mode:(auto always never)' \
            '(-h --help)'{{-h,--help}}'[Show help]' \
            '*::program argument:'
          ;;
        project)
          if (( CURRENT == 2 )); then
            _values 'project action' check
          else
            _arguments \
              '2:project directory:_files -/' \
              '--json[Emit structured JSON]' \
              '--quiet[Suppress Lingua diagnostics]' \
              '--color=[Control diagnostic color]:mode:(auto always never)' \
              '(-h --help)'{{-h,--help}}'[Show help]'
          fi
          ;;
        http)
          if (( CURRENT == 2 )); then
            _values 'http action' run
          else
            _arguments \
              '--env=[Exported environment JSON file]:file:_files' \
              '*--var-from-env=[Bind secret variable from process.env]:name:' \
              '--timeout=[Set request timeout in milliseconds]:milliseconds:' \
              '--max-body=[Cap emitted response body bytes]:bytes:' \
              '--allow-private-hosts[Allow non-loopback private or metadata hosts]' \
              '--json[Emit structured JSON]' \
              '--quiet[Suppress Lingua diagnostics]' \
              '--color=[Control diagnostic color]:mode:(auto always never)' \
              '(-h --help)'{{-h,--help}}'[Show help]' \
              '*:http request file:_files'
          fi
          ;;
        capsule)
          if (( CURRENT == 2 )); then
            _values 'capsule action' validate replay verify verify-suite
          else
            capsule_flags=()
            case "${{words[2]}}" in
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
            esac
            _arguments \
              '2:capsule file:_files' \
              "${{capsule_flags[@]}}" \
              '--json[Emit structured JSON]' \
              '--quiet[Suppress Lingua diagnostics]' \
              '--color=[Control diagnostic color]:mode:(auto always never)' \
              '(-h --help)'{{-h,--help}}'[Show help]'
          fi
          ;;
        repro)
          if (( CURRENT == 2 )); then
            _values 'repro action' pack review run
          else
            repro_flags=()
            case "${{words[2]}}" in
              pack) repro_flags=(
                '--entry=[Relative .mjs or .cjs entry path]:path:'
                '*--file=[Supplemental file relative to --root]:file:_files'
                '--root=[Directory packed files are read from]:directory:_files -/'
                '--node=[Requested Node.js major]:major:'
              ) ;;
              run) repro_flags=('--approve=[Approval token from lingua repro review]:token:') ;;
            esac
            _arguments \
              '2:file:_files' \
              "${{repro_flags[@]}}" \
              '--json[Emit structured JSON]' \
              '--quiet[Suppress Lingua diagnostics]' \
              '--color=[Control diagnostic color]:mode:(auto always never)' \
              '(-h --help)'{{-h,--help}}'[Show help]'
          fi
          ;;
        list)
          _values 'list target' utilities
          ;;
        completion)
          _arguments             '1:completion target:(bash zsh fish install)'             '--yes[Install without an interactive confirmation]'             '--dry-run[Show detected shells and target files without writing]'             '--color=[Control diagnostic color]:mode:(auto always never)'             '(-h --help)'{{-h,--help}}'[Show help]'
          ;;
      esac
      ;;
  esac
}}
if (( $+functions[compdef] )); then
  compdef _lingua lingua
fi
"#
    )
}

fn render_fish() -> String {
    let utility_lines = sorted_utility_ids()
        .into_iter()
        .map(|id| {
            format!("complete -c lingua -n '__fish_lingua_needs_first_argument utility' -a '{id}'")
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r#"# lingua fish completion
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
            case {COMMAND_WORDS}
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
            case --color --input --option --stdin --timeout --env --var-from-env --max-body
                set skip_next 1
            case '--color=*' '--input=*' '--option=*' '--stdin=*' '--timeout=*' '--env=*' '--var-from-env=*' '--max-body=*' --json --quiet --help -h --allow-private-hosts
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

complete -c lingua -l help -s h -d 'Show help'
complete -c lingua -l version -s v -d 'Print the CLI version'
complete -c lingua -l color -r -f -a '{COLOR_WORDS}' -d 'Control diagnostic color'
complete -c lingua -l json -d 'Emit structured JSON'
complete -c lingua -l quiet -d 'Suppress Lingua diagnostics'

{utility_lines}
complete -c lingua -n '__fish_lingua_using_command utility' -l input -r -F -d 'Read input from a file'
complete -c lingua -n '__fish_lingua_using_command utility' -l option -r -d 'Pass an adapter key=value option'

complete -c lingua -n '__fish_lingua_using_command run' -l stdin -r -F -d 'Forward a file as program stdin'
complete -c lingua -n '__fish_lingua_using_command run' -l timeout -r -d 'Set wall-clock timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_command run' -l env -r -d 'Add an explicit NAME=value environment entry'

complete -c lingua -n '__fish_lingua_needs_first_argument project' -a 'check'

complete -c lingua -n '__fish_lingua_needs_first_argument http' -a 'run'
complete -c lingua -n '__fish_lingua_using_http_action run' -l env -r -F -d 'Exported environment JSON file'
complete -c lingua -n '__fish_lingua_using_http_action run' -l var-from-env -r -d 'Bind secret variable from process.env'
complete -c lingua -n '__fish_lingua_using_http_action run' -l timeout -r -d 'Set request timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_http_action run' -l max-body -r -d 'Cap emitted response body bytes'
complete -c lingua -n '__fish_lingua_using_http_action run' -l allow-private-hosts -d 'Allow non-loopback private or metadata hosts'

complete -c lingua -n '__fish_lingua_needs_first_argument capsule' -a 'validate replay verify verify-suite'
complete -c lingua -n '__fish_lingua_using_capsule_action verify' -l target -r -d 'Current relative source file'
complete -c lingua -n '__fish_lingua_using_capsule_action verify-suite' -l root -r -d 'Suite target root'
complete -c lingua -n '__fish_lingua_using_capsule_action replay; or __fish_lingua_using_capsule_action verify; or __fish_lingua_using_capsule_action verify-suite' -l timeout -r -d 'Set per-case execution timeout in milliseconds'
complete -c lingua -n '__fish_lingua_using_capsule_action replay; or __fish_lingua_using_capsule_action verify; or __fish_lingua_using_capsule_action verify-suite' -l env -r -d 'Add an explicit NAME=value environment entry'

complete -c lingua -n '__fish_lingua_needs_first_argument repro' -a 'pack review run'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l entry -r -d 'Relative .mjs or .cjs entry path'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l file -r -F -d 'Supplemental file relative to --root'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l root -r -d 'Directory packed files are read from'
complete -c lingua -n '__fish_lingua_using_repro_action pack' -l node -r -d 'Requested Node.js major'
complete -c lingua -n '__fish_lingua_using_repro_action run' -l approve -r -d 'Approval token from lingua repro review'

complete -c lingua -n '__fish_lingua_needs_first_argument list' -a 'utilities'
complete -c lingua -n '__fish_lingua_needs_first_argument completion' -a '{SHELL_WORDS}'
complete -c lingua -n '__fish_lingua_using_command completion' -l yes -d 'Install without interactive confirmation'
complete -c lingua -n '__fish_lingua_using_command completion' -l dry-run -d 'Show the install plan without writing files'
"#
    )
}
