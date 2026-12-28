//! The Rust port of `src/cli/helpCatalog.ts`.

#![forbid(unsafe_code)]

const TITLE: &str = "lingua \u{2014} local code runner CLI";

struct HelpCommand {
    id: &'static str,
    invocation: &'static str,
    summary: &'static str,
    first_example: &'static str,
}

struct HelpFlag {
    syntax: &'static str,
    summary: &'static str,
}

struct HelpExitCode {
    code: u8,
    summary: &'static str,
}

const COMMANDS: &[HelpCommand] = &[
    HelpCommand {
        id: "utility",
        invocation: "lingua utility <utility-id> [--input <file>] [--json] [--quiet] [--option key=value ...]",
        summary: "Run a focused developer utility from a pipe or file.",
        first_example: "echo '{\"a\":1}' | lingua utility json-format",
    },
    HelpCommand {
        id: "project-check",
        invocation: "lingua project check [<dir>] [--json] [--quiet]",
        summary: "Validate committed .lingua/http/*.json and .lingua/sql/*.sql files.",
        first_example: "lingua project check . --json",
    },
    HelpCommand {
        id: "http-run",
        invocation: "lingua http run <file.json> [<file.json> ...] [--env <file>] [--var-from-env NAME ...] [--timeout <ms>] [--max-body <bytes>] [--allow-private-hosts] [--json] [--quiet]",
        summary: "Execute committed .lingua/http/*.json contracts and evaluate assertions.",
        first_example: "lingua http run .lingua/http/health.json --json",
    },
    HelpCommand {
        id: "capsule-validate",
        invocation: "lingua capsule validate <file> [--json] [--quiet]",
        summary: "Validate a RunCapsuleV1 file without executing it.",
        first_example: "lingua capsule validate ./run.capsule.json",
    },
    HelpCommand {
        id: "capsule-replay",
        invocation: "lingua capsule replay <file> [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]",
        summary: "Verify and replay the single source stored in a Run Capsule.",
        first_example: "lingua capsule replay ./run.capsule.json --json",
    },
    HelpCommand {
        id: "capsule-verify",
        invocation: "lingua capsule verify <file> [--target <file>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]",
        summary: "Strictly verify captured source or an explicit current file against recorded streams.",
        first_example: "lingua capsule verify ./run.capsule.json --json",
    },
    HelpCommand {
        id: "capsule-verify-suite",
        invocation: "lingua capsule verify-suite <suite> [--root <directory>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet]",
        summary: "Serially verify current files against independent Capsule baselines.",
        first_example: "lingua capsule verify-suite ./regression.lingua-suite.json --root . --json",
    },
    HelpCommand {
        id: "repro-pack",
        invocation: "lingua repro pack <capsule> --entry <path> [--file <path> ...] [--root <directory>] [--node <major>]",
        summary: "Wrap a JavaScript Run Capsule and chosen files into a reproduction envelope.",
        first_example: "lingua repro pack ./run.capsule.json --entry main.mjs --file lib/sum.mjs > repro.json",
    },
    HelpCommand {
        id: "repro-review",
        invocation: "lingua repro review <envelope> [--json] [--quiet]",
        summary: "Show what a reproduction asks for and the token that approves it.",
        first_example: "lingua repro review ./repro.json",
    },
    HelpCommand {
        id: "repro-run",
        invocation: "lingua repro run <envelope> --approve <token> [--json] [--quiet]",
        summary: "Run an approved reproduction inside a containment backend, or refuse.",
        first_example: "lingua repro run ./repro.json --approve <token> --json",
    },
    HelpCommand {
        id: "run",
        invocation: "lingua run <file-or-directory> [--stdin <file>] [--timeout <ms>] [--env NAME=value ...] [--json] [--quiet] [-- args...]",
        summary: "Run a source file or conventional project root.",
        first_example: "lingua run ./script.py --stdin input.txt -- --verbose",
    },
    HelpCommand {
        id: "list-utilities",
        invocation: "lingua list utilities [--json] [--quiet]",
        summary: "Discover utility ids, input kinds, output kinds, and options.",
        first_example: "lingua list utilities --json",
    },
    HelpCommand {
        id: "completion",
        invocation: "lingua completion [bash|zsh|fish|install] [--yes] [--dry-run]",
        summary: "Install completions interactively or print one shell script.",
        first_example: "lingua completion",
    },
];

const FLAGS: &[HelpFlag] = &[
    HelpFlag {
        syntax: "--target <file>",
        summary: "Execute an explicit current relative file instead of captured source.",
    },
    HelpFlag {
        syntax: "--root <directory>",
        summary: "Resolve suite targets or packed files inside this directory; defaults to cwd.",
    },
    HelpFlag {
        syntax: "--entry <path>",
        summary: "Relative .mjs or .cjs path the capsule source is staged at.",
    },
    HelpFlag {
        syntax: "--file <path>",
        summary: "Repeat to add a supplemental file, relative to --root.",
    },
    HelpFlag {
        syntax: "--node <major>",
        summary: "Node.js major the reproduction requests; defaults to the current one.",
    },
    HelpFlag {
        syntax: "--approve <token>",
        summary: "Approval token printed by lingua repro review.",
    },
    HelpFlag {
        syntax: "--input <file>",
        summary: "Read utility input from a file instead of stdin.",
    },
    HelpFlag {
        syntax: "--stdin <file>",
        summary: "Forward a file as program stdin.",
    },
    HelpFlag {
        syntax: "--timeout <ms>",
        summary: "Stop run, replay, or HTTP execution after 100\u{2013}300000 ms.",
    },
    HelpFlag {
        syntax: "--env <NAME=value|file>",
        summary: "Repeat NAME=value for child-process runs, or pass an exported environment JSON file to http run.",
    },
    HelpFlag {
        syntax: "--var-from-env <NAME>",
        summary: "Repeat to bind a secret variable from process.env without placing values in argv.",
    },
    HelpFlag {
        syntax: "--max-body <bytes>",
        summary: "Cap emitted HTTP response body bytes (0\u{2013}4194304; default 65536).",
    },
    HelpFlag {
        syntax: "--allow-private-hosts",
        summary: "Allow non-loopback private, link-local, or cloud metadata hosts in http run.",
    },
    HelpFlag {
        syntax: "--option key=value",
        summary: "Repeat to pass an adapter option.",
    },
    HelpFlag {
        syntax: "--json",
        summary: "Emit a stable structured JSON body instead of plain text.",
    },
    HelpFlag {
        syntax: "--quiet",
        summary: "Suppress Lingua diagnostics while preserving command output.",
    },
    HelpFlag {
        syntax: "--yes",
        summary: "Approve detected shell-completion changes without prompting.",
    },
    HelpFlag {
        syntax: "--dry-run",
        summary: "Show detected shells and target files without writing.",
    },
    HelpFlag {
        syntax: "--color <auto|always|never>",
        summary: "Control diagnostic color. The default is auto.",
    },
    HelpFlag {
        syntax: "--",
        summary: "Forward every remaining token to the executed program unchanged.",
    },
    HelpFlag {
        syntax: "--help, -h",
        summary: "Show help.",
    },
    HelpFlag {
        syntax: "--version, -v",
        summary: "Print the CLI version.",
    },
];

const EXIT_CODES: &[HelpExitCode] = &[
    HelpExitCode {
        code: 0,
        summary: "Command completed successfully.",
    },
    HelpExitCode {
        code: 1,
        summary: "Arguments, input, file, or shape are invalid.",
    },
    HelpExitCode {
        code: 2,
        summary: "Execution failed, timed out, stopped, or exited non-zero.",
    },
    HelpExitCode {
        code: 3,
        summary: "Runtime, mode, toolchain, output, or private-host target is unsupported or blocked.",
    },
    HelpExitCode {
        code: 4,
        summary: "An unexpected exception reached the CLI boundary.",
    },
    HelpExitCode {
        code: 5,
        summary: "Strict verification detected output drift or an HTTP assertion failed.",
    },
    HelpExitCode {
        code: 6,
        summary: "Strict verification could not establish complete evidence.",
    },
];

fn pad(value: &str, width: usize) -> String {
    let mut out = value.to_string();
    let len = value.encode_utf16().count();
    for _ in len..width {
        out.push(' ');
    }
    out
}

/// Port of `renderCliHelpText` (`src/cli/helpCatalog.ts:489`).
pub fn render_cli_help_text() -> Result<String, String> {
    let usage = COMMANDS
        .iter()
        .map(|cmd| format!("  {}", cmd.invocation))
        .collect::<Vec<_>>()
        .join("\n");
    let commands = COMMANDS
        .iter()
        .map(|cmd| {
            format!(
                "  {} {}",
                pad(&cmd.id.replacen('-', " ", 1), 18),
                cmd.summary
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let flags = FLAGS
        .iter()
        .map(|flag| format!("  {} {}", pad(flag.syntax, 30), flag.summary))
        .collect::<Vec<_>>()
        .join("\n");
    let exit_codes = EXIT_CODES
        .iter()
        .map(|ec| format!("  {}  {}", ec.code, ec.summary))
        .collect::<Vec<_>>()
        .join("\n");
    let examples = COMMANDS
        .iter()
        .map(|cmd| format!("  {}", cmd.first_example))
        .collect::<Vec<_>>()
        .join("\n");

    Ok(format!(
        "{TITLE}\n\nUsage:\n{usage}\n  lingua --version\n  lingua --help\n\nCommands:\n{commands}\n\nFlags:\n{flags}\n\nExit codes:\n{exit_codes}\n\nExamples:\n{examples}\n"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_all_help_sections_with_expected_padding() {
        let text = render_cli_help_text().unwrap();
        assert!(text.starts_with("lingua — local code runner CLI\n\nUsage:\n"));
        assert!(text.contains("\nCommands:\n  utility            "));
        assert!(text.contains("\n  capsule verify-suite "));
        assert!(text.contains("\nFlags:\n  --target <file>"));
        assert!(text.contains("\nExit codes:\n  0  Command completed successfully.\n"));
        assert!(text.contains("\nExamples:\n  echo '{\"a\":1}' | lingua utility json-format\n"));
        assert!(text.ends_with("  lingua completion\n"));
    }
}
