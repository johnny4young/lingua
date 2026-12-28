//! Written by `rust-anything app lift`: every command is answered in Rust.

use std::process::ExitCode;

use clap::ArgMatches;

mod envvarscopes;
mod helpcatalog;
mod httpworkspaceheaders;
mod repropolicy;
mod runcapsule;
mod sensitivequeryparam;
mod urlcomponent;

pub fn dispatch(command: &str, matches: &ArgMatches) -> Option<ExitCode> {
    match command {
        "lingua" | "list" | "completion" => Some(helpcatalog::run(command, matches)),
        "capsule" => Some(runcapsule::run(command, matches)),
        "http" => Some(httpworkspaceheaders::run(command, matches)),
        "utility" => Some(urlcomponent::run(command, matches)),
        "repro" => Some(repropolicy::run(command, matches)),
        "project" => Some(sensitivequeryparam::run(command, matches)),
        "run" => Some(envvarscopes::run(command, matches)),
        _ => None,
    }
}
