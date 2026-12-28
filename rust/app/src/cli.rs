#[path = "capsule_parse.rs"]
pub(crate) mod capsule_parse;
#[path = "cli_io.rs"]
pub(crate) mod cli_io;
#[path = "completion_install.rs"]
pub(crate) mod completion_install;
#[path = "completion_render.rs"]
pub(crate) mod completion_render;
#[path = "http_client.rs"]
pub(crate) mod http_client;
#[path = "js_json.rs"]
pub(crate) mod js_json;
#[path = "js_runner.rs"]
pub(crate) mod js_runner;
#[path = "process_probe.rs"]
pub(crate) mod process_probe;
#[path = "project_check.rs"]
pub(crate) mod project_check;
#[path = "repro_engine.rs"]
pub(crate) mod repro_engine;
#[path = "runtime_targets.rs"]
pub(crate) mod runtime_targets;
#[path = "sql_redact.rs"]
pub(crate) mod sql_redact;
#[path = "utility_adapters_extra.rs"]
pub(crate) mod utility_adapters_extra;
#[path = "utility_catalog.rs"]
pub(crate) mod utility_catalog;
#[path = "utility_engine.rs"]
pub(crate) mod utility_engine;

use std::ffi::OsString;

use clap::{Arg, ArgAction, Command, value_parser};

/// The command `units::dispatch` gets when argv names no subcommand.
pub const ROOT: &str = "lingua";

fn rest() -> Arg {
    Arg::new("args")
        .num_args(0..)
        .trailing_var_arg(true)
        .allow_hyphen_values(true)
        .value_parser(value_parser!(OsString))
}

fn passthrough_subcommand(name: &'static str) -> Command {
    Command::new(name)
        .disable_help_flag(true)
        .disable_version_flag(true)
        .arg(rest())
}

/// Routes argv to a command. Anything this parser rejects falls through to the root dispatcher.
pub fn command() -> Command {
    Command::new(ROOT)
        .disable_help_flag(true)
        .disable_version_flag(true)
        .disable_help_subcommand(true)
        .args_conflicts_with_subcommands(true)
        .arg(
            Arg::new("color")
                .long("color")
                .num_args(0..=1)
                .action(ArgAction::Append)
                .value_parser(value_parser!(OsString)),
        )
        .arg(Arg::new("help").long("help").action(ArgAction::Count))
        .arg(Arg::new("json").long("json").action(ArgAction::Count))
        .arg(Arg::new("quiet").long("quiet").action(ArgAction::Count))
        .arg(Arg::new("short-h").short('h').action(ArgAction::Count))
        .arg(Arg::new("short-v").short('v').action(ArgAction::Count))
        .arg(Arg::new("version").long("version").action(ArgAction::Count))
        .arg(rest())
        .subcommand(passthrough_subcommand("capsule"))
        .subcommand(passthrough_subcommand("completion"))
        .subcommand(passthrough_subcommand("http"))
        .subcommand(passthrough_subcommand("list"))
        .subcommand(passthrough_subcommand("project"))
        .subcommand(passthrough_subcommand("repro"))
        .subcommand(passthrough_subcommand("run"))
        .subcommand(passthrough_subcommand("utility"))
}
