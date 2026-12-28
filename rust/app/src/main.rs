mod cli;
mod cli_io;
mod completion_install;
mod completion_render;
mod http_client;
mod js_json;
mod js_runner;
mod original;
mod project_check;
mod repro_engine;
mod runtime_targets;
mod sql_redact;
mod units;
mod utility_adapters_extra;
mod utility_catalog;
mod utility_engine;

use std::ffi::OsString;
use std::process::ExitCode;

fn main() -> ExitCode {
    original::report_fallbacks();
    let argv: Vec<OsString> = std::env::args_os().collect();
    if std::env::var_os("RUST_ANYTHING_MODE").is_none_or(|mode| mode != "old")
        && let Ok(matches) = cli::command().try_get_matches_from(&argv)
    {
        let (command, sub) = matches.subcommand().unwrap_or((cli::ROOT, &matches));
        if let Some(code) = units::dispatch(command, sub) {
            return code;
        }
    }
    original::run(&argv[1..])
}
