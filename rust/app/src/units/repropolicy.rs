//! Glue from the front door to `repropolicy-rs`: owns `lingua repro`
//! subcommand argument validation, `--help`, and FIFO-safe ENOENT preflight
//! in pure Rust, delegating live pack/review/run on existing files to the original.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    sniff_output_options,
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

fn parse_node_major(raw: &str) -> Result<(), String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err("--node must be a Node.js major version, such as 26".to_string());
    }
    Ok(())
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
    if args.first().map(String::as_str) != Some("repro") {
        return crate::original::run(&raw_os);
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
    let mut entry: Option<&str> = None;
    let mut root: Option<&str> = None;
    let mut approve: Option<&str> = None;
    let mut node_seen = false;
    let mut positionals: Vec<&str> = Vec::new();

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
                "--file" => {}
                "--node" => {
                    if node_seen {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            "--node may be supplied once.",
                        );
                    }
                    if let Err(detail) = parse_node_major(value) {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            &detail,
                        );
                    }
                    node_seen = true;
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
                    entry = Some(value);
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
                    root = Some(value);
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
                    approve = Some(value);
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
        positionals.push(arg);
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
    let target_path = positionals[0];
    if let Err(err) = std::fs::metadata(target_path)
        && err.kind() == ErrorKind::NotFound
    {
        let label = format!("lingua repro {sub}");
        return emit_failure(
            opts,
            &label,
            1,
            "file-not-found",
            &format!("ENOENT: no such file or directory, open '{target_path}'"),
        );
    }

    // Keep the wired crate linked for upcoming native repro review/policy execution.
    let _ = repropolicy_rs::port::is_record;
    crate::original::run(&raw_os)
}
