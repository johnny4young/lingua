//! Glue from the front door to `helpcatalog-rs`: owns top-level `lingua` help,
//! version, color validation, and unknown-command diagnostics in pure Rust.

use std::ffi::OsString;
use std::io::{ErrorKind, IsTerminal, Write};
use std::process::ExitCode;

use clap::ArgMatches;

const CLI_VERSION: &str = env!("LINGUA_CLI_VERSION");

const TOP_LEVEL_COMMANDS: [&str; 8] = [
    "utility",
    "run",
    "project",
    "http",
    "capsule",
    "repro",
    "list",
    "completion",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum ColorMode {
    Auto,
    Always,
    Never,
}

impl ColorMode {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "auto" => Some(Self::Auto),
            "always" => Some(Self::Always),
            "never" => Some(Self::Never),
            _ => None,
        }
    }
}

#[derive(Clone, Copy)]
struct OutputOpts {
    json: bool,
    quiet: bool,
    color: ColorMode,
}

fn sniff_output_options(argv: &[String]) -> OutputOpts {
    let scan = match argv.iter().position(|a| a == "--") {
        Some(idx) => &argv[..idx],
        None => argv,
    };
    let mut color = ColorMode::Auto;
    let mut i = 0usize;
    while i < scan.len() {
        let arg = &scan[i];
        let raw = if arg == "--color" {
            let next = scan.get(i + 1).map(String::as_str);
            i += 1;
            next
        } else {
            arg.strip_prefix("--color=")
        };
        if let Some(parsed) = raw.and_then(ColorMode::parse) {
            color = parsed;
        }
        i += 1;
    }
    OutputOpts {
        json: scan.iter().any(|a| a == "--json"),
        quiet: scan.iter().any(|a| a == "--quiet"),
        color,
    }
}

fn extract_color_flag(argv: &[String]) -> Result<(Vec<String>, ColorMode), String> {
    let scan_limit = argv.iter().position(|a| a == "--").unwrap_or(argv.len());
    let mut retained = Vec::with_capacity(argv.len());
    let mut color = ColorMode::Auto;
    let mut seen = false;
    let mut i = 0usize;

    while i < argv.len() {
        let arg = &argv[i];
        if i >= scan_limit {
            retained.push(arg.clone());
            i += 1;
            continue;
        }
        let raw = if arg == "--color" {
            if i + 1 >= scan_limit {
                return Err("--color requires a value: auto, always, or never".to_string());
            }
            i += 1;
            Some(argv[i].as_str())
        } else {
            arg.strip_prefix("--color=")
        };

        let Some(raw_val) = raw else {
            retained.push(arg.clone());
            i += 1;
            continue;
        };
        if seen {
            return Err("--color may be specified only once".to_string());
        }
        let Some(mode) = ColorMode::parse(raw_val) else {
            let shown = if raw_val.is_empty() {
                "(empty)"
            } else {
                raw_val
            };
            return Err(format!(
                "--color expects auto|always|never; got \"{shown}\""
            ));
        };
        seen = true;
        color = mode;
        i += 1;
    }

    Ok((retained, color))
}

fn node_has_colors(is_stdout: bool) -> bool {
    let is_tty = if is_stdout {
        std::io::stdout().is_terminal()
    } else {
        std::io::stderr().is_terminal()
    };
    if !is_tty {
        return false;
    }
    if std::env::var_os("NODE_DISABLE_COLORS").is_some() {
        return false;
    }
    if let Ok(force) = std::env::var("FORCE_COLOR") {
        let lower = force.to_ascii_lowercase();
        if lower == "0" || lower == "false" {
            return false;
        }
        return true;
    }
    let Some(term) = std::env::var("TERM").ok().filter(|t| !t.is_empty()) else {
        return false;
    };
    if term.eq_ignore_ascii_case("dumb") {
        return false;
    }
    if std::env::var_os("CI").is_some() {
        const COLOR_CI_VARS: [&str; 8] = [
            "GITHUB_ACTIONS",
            "TRAVIS",
            "CIRCLECI",
            "GITLAB_CI",
            "BUILDKITE",
            "DRONE",
            "APPVEYOR",
            "GITEA_ACTIONS",
        ];
        if !COLOR_CI_VARS
            .iter()
            .any(|var| std::env::var_os(var).is_some())
        {
            return false;
        }
    }
    true
}

fn should_use_color(mode: ColorMode, is_stdout: bool) -> bool {
    match mode {
        ColorMode::Always => true,
        ColorMode::Never => false,
        ColorMode::Auto => {
            if std::env::var_os("NO_COLOR").is_some() {
                return false;
            }
            node_has_colors(is_stdout)
        }
    }
}

fn render_cli_help(mode: ColorMode, help_text: &str) -> String {
    if !should_use_color(mode, true) {
        return help_text.to_string();
    }
    help_text
        .split('\n')
        .enumerate()
        .map(|(index, line)| {
            if index == 0 {
                format!("\x1b[36m{line}\x1b[0m")
            } else if matches!(
                line,
                "Usage:" | "Commands:" | "Flags:" | "Exit codes:" | "Examples:"
            ) {
                format!("\x1b[1m{line}\x1b[0m")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn neutralize_control_characters(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let code = u32::from(ch);
        let control =
            (code <= 0x1f && code != 0x0a && code != 0x09) || (0x7f..=0x9f).contains(&code);
        if control {
            out.push_str(&format!("\\x{code:02x}"));
        } else {
            out.push(ch);
        }
    }
    out
}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn write_stdout_raw(text: &str) -> Result<(), ErrorKind> {
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(text.as_bytes()).map_err(|err| err.kind())
}

fn finish_stdout(text: &str) -> ExitCode {
    match write_stdout_raw(text) {
        Ok(()) | Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(4),
    }
}

fn emit_failure(opts: OutputOpts, exit_code: u8, reason: &str, detail: &str) -> ExitCode {
    if opts.json {
        let body = format!(
            "{{\"ok\":false,\"reason\":{},\"detail\":{}}}\n",
            json_escape(reason),
            json_escape(detail)
        );
        return match write_stdout_raw(&body) {
            Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
            _ => ExitCode::from(exit_code),
        };
    }
    if opts.quiet {
        return ExitCode::from(exit_code);
    }
    let colored = should_use_color(opts.color, false);
    let label = if colored {
        "\x1b[1mlingua\x1b[0m"
    } else {
        "lingua"
    };
    let marker = if colored {
        format!("\x1b[31merror[{reason}]\x1b[0m")
    } else {
        format!("error[{reason}]")
    };
    let safe_detail = neutralize_control_characters(detail);
    let line = format!("{label}: {marker}: {safe_detail}\n");
    let mut stderr = std::io::stderr().lock();
    match stderr.write_all(line.as_bytes()) {
        Err(err) if err.kind() == ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        _ => ExitCode::from(exit_code),
    }
}

pub fn run(_command: &str, _matches: &ArgMatches) -> ExitCode {
    let raw_os: Vec<OsString> = std::env::args_os().skip(1).collect();
    let Some(argv) = raw_os
        .iter()
        .map(|s| s.to_str().map(str::to_string))
        .collect::<Option<Vec<String>>>()
    else {
        return crate::original::run(&raw_os);
    };

    let fallback_opts = sniff_output_options(&argv);
    let (args, color) = match extract_color_flag(&argv) {
        Ok(pair) => pair,
        Err(detail) => return emit_failure(fallback_opts, 1, "invalid-arguments", &detail),
    };

    if args.is_empty() {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(fallback_opts, 4, "internal-error", &detail),
        };
    }

    let first = args[0].as_str();
    if first == "--version" || first == "-v" {
        if args.len() > 1 {
            let extra = args[1..].join(" ");
            return emit_failure(
                fallback_opts,
                1,
                "invalid-arguments",
                &format!("--version does not accept additional arguments (got: {extra})"),
            );
        }
        return finish_stdout(&format!("{CLI_VERSION}\n"));
    }

    if first == "--help" || first == "-h" {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(fallback_opts, 4, "internal-error", &detail),
        };
    }

    if TOP_LEVEL_COMMANDS.contains(&first) {
        return crate::original::run(&raw_os);
    }

    emit_failure(
        fallback_opts,
        1,
        "invalid-arguments",
        &format!("Unknown command \"{first}\". Run \"lingua --help\" for usage."),
    )
}
