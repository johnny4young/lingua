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

/// Routes argv to a command. Anything this parser rejects runs the original, so it never
/// has to match every way the original accepts its arguments.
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
