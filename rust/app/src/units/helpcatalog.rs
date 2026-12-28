//! Glue from the front door to `helpcatalog-rs`: owns `lingua` (root help,
//! version, unknown commands), `lingua list utilities`, and `lingua completion
//! <bash|zsh|fish>` in pure Rust, delegating `completion install` to the original.

use std::ffi::OsString;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    ColorMode, OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    sniff_output_options,
};
use crate::completion_render::render_completion;
use crate::utility_catalog::{render_list_utilities_json, render_list_utilities_text};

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

const LIST_ALLOWED_FLAGS: &str = "--json, --quiet, --color, --help";
const COMPLETION_ALLOWED_FLAGS: &str = "--yes, --dry-run, --color, --help";

fn emit_help(color: ColorMode, fallback_opts: OutputOpts) -> ExitCode {
    match helpcatalog_rs::port::render_cli_help_text() {
        Ok(help) => finish_stdout(&render_cli_help(color, &help)),
        Err(detail) => emit_failure(
            fallback_opts,
            "lingua",
            4,
            "internal-error",
            &format!("Unexpected internal error: {detail}"),
        ),
    }
}

fn run_list(rest: &[String], color: ColorMode, fallback_opts: OutputOpts) -> ExitCode {
    if rest.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua list requires a subcommand. Available: utilities",
        );
    }
    let sub = rest[0].as_str();
    if sub == "--help" || sub == "-h" {
        return emit_help(color, fallback_opts);
    }
    if sub != "utilities" {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown list subcommand \"{sub}\". Available: utilities"),
        );
    }
    let mut json = false;
    let mut help = false;
    for arg in &rest[1..] {
        match arg.as_str() {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => {}
            other => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown argument \"{other}\" for \"lingua list utilities\". Allowed: {LIST_ALLOWED_FLAGS}"
                    ),
                );
            }
        }
    }
    if help {
        return emit_help(color, fallback_opts);
    }
    if json {
        finish_stdout(&render_list_utilities_json())
    } else {
        finish_stdout(&render_list_utilities_text())
    }
}

fn run_completion(rest: &[String], color: ColorMode, fallback_opts: OutputOpts) -> ExitCode {
    let mut help = false;
    let mut yes = false;
    let mut dry_run = false;
    let mut positionals: Vec<&str> = Vec::new();
    for arg in rest {
        match arg.as_str() {
            "--help" | "-h" => help = true,
            "--yes" => yes = true,
            "--dry-run" => dry_run = true,
            a if a.starts_with('-') => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua completion\". Allowed: {COMPLETION_ALLOWED_FLAGS}"
                    ),
                );
            }
            a => positionals.push(a),
        }
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua completion accepts one <shell>; got {}: {}",
                positionals.len(),
                positionals.join(", ")
            ),
        );
    }
    let shell = positionals.first().copied();
    if !help
        && let Some(target) = shell
        && target != "install"
        && !matches!(target, "bash" | "zsh" | "fish")
    {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown completion target \"{target}\". Available: install, bash, zsh, fish"),
        );
    }
    let installing = shell.is_none() || shell == Some("install");
    if !installing && (yes || dry_run) {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "--yes and --dry-run are only valid for completion installation",
        );
    }
    if help {
        return emit_help(color, fallback_opts);
    }
    if installing {
        return crate::completion_install::run_completion_install(yes, dry_run, color);
    }
    let Some(script) = shell.and_then(render_completion) else {
        return emit_failure(
            fallback_opts,
            "lingua completion",
            1,
            "missing-shell",
            "Expected one of: bash, zsh, fish.",
        );
    };
    finish_stdout(&script)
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
        Err(detail) => {
            return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
        }
    };

    if args.is_empty() {
        return emit_help(color, fallback_opts);
    }

    let first = args[0].as_str();
    if first == "list" {
        return run_list(&args[1..], color, fallback_opts);
    }
    if first == "completion" {
        return run_completion(&args[1..], color, fallback_opts);
    }

    if first == "--version" || first == "-v" {
        if args.len() > 1 {
            let extra = args[1..].join(" ");
            return emit_failure(
                fallback_opts,
                "lingua",
                1,
                "invalid-arguments",
                &format!("--version does not accept additional arguments (got: {extra})"),
            );
        }
        return finish_stdout(&format!("{CLI_VERSION}\n"));
    }

    if first == "--help" || first == "-h" {
        return emit_help(color, fallback_opts);
    }

    if TOP_LEVEL_COMMANDS.contains(&first) {
        if let Some(code) = crate::units::dispatch(first, _matches) {
            return code;
        }
        return crate::original::run(&raw_os);
    }

    emit_failure(
        fallback_opts,
        "lingua",
        1,
        "invalid-arguments",
        &format!("Unknown command \"{first}\". Run \"lingua --help\" for usage."),
    )
}
