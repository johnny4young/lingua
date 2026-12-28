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
                .num_args(1)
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
        .subcommand(
            Command::new("capsule")
                .disable_help_flag(true)
                .arg(
                    Arg::new("color")
                        .long("color")
                        .num_args(1)
                        .action(ArgAction::Append)
                        .value_parser(value_parser!(OsString)),
                )
                .arg(Arg::new("json").long("json").action(ArgAction::Count))
                .arg(Arg::new("quiet").long("quiet").action(ArgAction::Count))
                .arg(rest()),
        )
        .subcommand(
            Command::new("completion")
                .disable_help_flag(true)
                .arg(Arg::new("dry-run").long("dry-run").action(ArgAction::Count))
                .arg(Arg::new("yes").long("yes").action(ArgAction::Count))
                .arg(rest()),
        )
        .subcommand(Command::new("http").disable_help_flag(true).arg(rest()))
        .subcommand(
            Command::new("list")
                .disable_help_flag(true)
                .arg(
                    Arg::new("color")
                        .long("color")
                        .num_args(1)
                        .action(ArgAction::Append)
                        .value_parser(value_parser!(OsString)),
                )
                .arg(Arg::new("json").long("json").action(ArgAction::Count))
                .arg(Arg::new("quiet").long("quiet").action(ArgAction::Count))
                .arg(rest()),
        )
        .subcommand(
            Command::new("project")
                .disable_help_flag(true)
                .arg(
                    Arg::new("color")
                        .long("color")
                        .num_args(1)
                        .action(ArgAction::Append)
                        .value_parser(value_parser!(OsString)),
                )
                .arg(Arg::new("json").long("json").action(ArgAction::Count))
                .arg(rest()),
        )
        .subcommand(Command::new("repro").disable_help_flag(true).arg(rest()))
        .subcommand(
            Command::new("run")
                .disable_help_flag(true)
                .arg(Arg::new("env").long("env").action(ArgAction::Count))
                .arg(Arg::new("stdin").long("stdin").action(ArgAction::Count))
                .arg(rest()),
        )
        .subcommand(
            Command::new("utility")
                .disable_help_flag(true)
                .arg(Arg::new("input").long("input").action(ArgAction::Count))
                .arg(Arg::new("option").long("option").action(ArgAction::Count))
                .arg(rest()),
        )
}
