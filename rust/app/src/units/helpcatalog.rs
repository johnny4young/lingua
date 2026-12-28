//! Glue from the front door to `helpcatalog-rs`: owns top-level `lingua` help,
//! version, color validation, and unknown-command diagnostics in pure Rust.

use std::ffi::OsString;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    emit_failure, extract_color_flag, finish_stdout, render_cli_help, sniff_output_options,
};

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
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(fallback_opts, "lingua", 4, "internal-error", &detail),
        };
    }

    let first = args[0].as_str();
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
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(fallback_opts, "lingua", 4, "internal-error", &detail),
        };
    }

    if TOP_LEVEL_COMMANDS.contains(&first) {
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
