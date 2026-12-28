//! Glue from the front door to `repropolicy-rs` and `repro_engine`: owns
//! the entire `lingua repro` command surface (`pack`, `review`, `run`) in
//! pure Rust with zero Node fallback.

use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    sniff_output_options,
};
use crate::cli::repro_engine::{
    ReproPackArgs, ReproReviewArgs, ReproRunArgs, run_repro_pack_command, run_repro_review_command,
    run_repro_run_command,
};

const REPRO_SUBCOMMANDS: &str = "pack <capsule>, review <envelope>, run <envelope>";
const REPRO_PACK_ALLOWED: &str =
    "--entry, --file, --root, --node, --json, --quiet, --color, --help";
const REPRO_REVIEW_ALLOWED: &str = "--json, --quiet, --color, --help";
const REPRO_RUN_ALLOWED: &str = "--approve, --json, --quiet, --color, --help";

fn require_flag_value<'a>(
    args: &'a [String],
    index: &mut usize,
    flag: &str,
) -> Result<&'a str, String> {
    let next = args.get(*index + 1).map(String::as_str);
    let Some(value) = next.filter(|v| !v.starts_with("--")) else {
        return Err(format!("{flag} requires a value"));
    };
    *index += 1;
    Ok(value)
}

fn non_empty_inline<'a>(arg: &'a str, flag: &str) -> Result<&'a str, String> {
    let prefix_len = flag.len() + 1;
    let value = &arg[prefix_len..];
    if value.is_empty() {
        return Err(format!("{flag} requires a value"));
    }
    Ok(value)
}

fn parse_node_major(raw: &str) -> Result<u64, String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err("--node must be a Node.js major version, such as 26".to_string());
    }
    Ok(raw.parse::<u64>().unwrap_or(u64::MAX))
}

pub fn run(_command: &str, _matches: &ArgMatches) -> ExitCode {
    let argv: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();

    let fallback_opts = sniff_output_options(&argv);
    let (args, color) = match extract_color_flag(&argv) {
        Ok(pair) => pair,
        Err(detail) => {
            return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
        }
    };
    if args.first().map(String::as_str) != Some("repro") {
        let first = args.first().map(String::as_str).unwrap_or("");
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown command \"{first}\". Run \"lingua --help\" for usage."),
        );
    }

    let rest = &args[1..];
    if rest.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("lingua repro requires a subcommand. Available: {REPRO_SUBCOMMANDS}"),
        );
    }

    let sub = rest[0].as_str();
    if sub == "--help" || sub == "-h" {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(
                fallback_opts,
                "lingua",
                4,
                "internal-error",
                &format!("Unexpected internal error: {detail}"),
            ),
        };
    }

    let (allowed_value_flags, allowed_text, target_label): (&[&str], &str, &str) = match sub {
        "pack" => (
            &["--entry", "--file", "--root", "--node"],
            REPRO_PACK_ALLOWED,
            "<capsule>",
        ),
        "review" => (&[], REPRO_REVIEW_ALLOWED, "<envelope>"),
        "run" => (&["--approve"], REPRO_RUN_ALLOWED, "<envelope>"),
        _ => {
            return emit_failure(
                fallback_opts,
                "lingua",
                1,
                "invalid-arguments",
                &format!("Unknown repro subcommand \"{sub}\". Available: {REPRO_SUBCOMMANDS}"),
            );
        }
    };

    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut entry: Option<String> = None;
    let mut root: Option<String> = None;
    let mut approve: Option<String> = None;
    let mut node_major: Option<u64> = None;
    let mut files: Vec<String> = Vec::new();
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 1usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => {
                help = true;
                i += 1;
                continue;
            }
            "--json" => {
                json = true;
                i += 1;
                continue;
            }
            "--quiet" => {
                quiet = true;
                i += 1;
                continue;
            }
            _ => {}
        }

        let name = arg.split('=').next().unwrap_or(arg);
        if allowed_value_flags.contains(&name) {
            let val_res = if arg.contains('=') {
                non_empty_inline(arg, name)
            } else {
                require_flag_value(rest, &mut i, name)
            };
            let value = match val_res {
                Ok(v) => v,
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            };
            match name {
                "--file" => files.push(value.to_string()),
                "--node" => {
                    if node_major.is_some() {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            "--node may be supplied once.",
                        );
                    }
                    match parse_node_major(value) {
                        Ok(major) => node_major = Some(major),
                        Err(detail) => {
                            return emit_failure(
                                fallback_opts,
                                "lingua",
                                1,
                                "invalid-arguments",
                                &detail,
                            );
                        }
                    }
                }
                "--entry" => {
                    if entry.is_some() {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            "--entry may be supplied once.",
                        );
                    }
                    entry = Some(value.to_string());
                }
                "--root" => {
                    if root.is_some() {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            "--root may be supplied once.",
                        );
                    }
                    root = Some(value.to_string());
                }
                "--approve" => {
                    if approve.is_some() {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            "--approve may be supplied once.",
                        );
                    }
                    approve = Some(value.to_string());
                }
                _ => {}
            }
            i += 1;
            continue;
        }

        if arg.starts_with('-') {
            return emit_failure(
                fallback_opts,
                "lingua",
                1,
                "invalid-arguments",
                &format!(
                    "Unknown flag \"{arg}\" for \"lingua repro {sub}\". Allowed: {allowed_text}"
                ),
            );
        }
        positionals.push(arg.to_string());
        i += 1;
    }

    if !help && positionals.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("lingua repro {sub} requires a {target_label} positional."),
        );
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua repro {sub} accepts one {target_label}; got {}: {}",
                positionals.len(),
                positionals.join(", ")
            ),
        );
    }
    if !help && sub == "pack" && entry.is_none() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua repro pack requires --entry <path>.",
        );
    }
    if !help && sub == "run" && approve.is_none() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua repro run requires --approve <token> from lingua repro review.",
        );
    }
    if help {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(text) => finish_stdout(&render_cli_help(color, &text)),
            Err(detail) => emit_failure(
                fallback_opts,
                "lingua",
                4,
                "internal-error",
                &format!("Unexpected internal error: {detail}"),
            ),
        };
    }

    let opts = OutputOpts { json, quiet, color };
    let target_path = positionals.remove(0);

    match sub {
        "pack" => run_repro_pack_command(ReproPackArgs {
            capsule_path: target_path,
            entry: entry.unwrap_or_default(),
            files,
            root,
            node_major,
            opts,
        }),
        "review" => run_repro_review_command(ReproReviewArgs {
            envelope_path: target_path,
            opts,
        }),
        "run" => run_repro_run_command(ReproRunArgs {
            envelope_path: target_path,
            approve: approve.unwrap_or_default(),
            opts,
        }),
        _ => unreachable!("subcommand already validated"),
    }
}
