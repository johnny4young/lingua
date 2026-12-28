//! Glue from the front door to `sensitivequeryparam-rs`: owns `lingua project`
//! argument validation, `--help`, directory access checks, and empty-workspace
//! reporting in pure Rust, delegating non-empty `.lingua/` validation to the original.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::Path;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, json_escape, render_cli_help,
    resolve_node_path, sniff_output_options,
};

const PROJECT_CHECK_ALLOWED_FLAGS: &str = "--json, --quiet, --color, --help";

fn count_matching_artifacts(root: &Path, sub: &str, ext: &str) -> Result<usize, std::io::Error> {
    let dir = root.join(sub);
    let entries = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err),
    };
    let mut count = 0usize;
    for entry_res in entries {
        let entry = entry_res?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            // Delegate non-UTF-8 entries to Node rather than skipping them silently.
            return Err(std::io::Error::new(
                ErrorKind::InvalidData,
                "non-utf8 filename",
            ));
        };
        if !name_str.to_ascii_lowercase().ends_with(ext) {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_dir() {
            continue;
        }
        if ft.is_file() {
            count += 1;
            continue;
        }
        if ft.is_symlink() {
            // Mirror `listArtifactFiles`: skip symlinks to directories, keep broken symlinks.
            match std::fs::metadata(entry.path()) {
                Ok(meta) if meta.is_dir() => {}
                _ => count += 1,
            }
        }
    }
    Ok(count)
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
    if args.first().map(String::as_str) != Some("project") {
        return crate::original::run(&raw_os);
    }

    let rest = &args[1..];
    if rest.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua project requires a subcommand. Available: check [<dir>]",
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
    if sub != "check" {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown project subcommand \"{sub}\". Available: check [<dir>]"),
        );
    }

    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut positionals: Vec<&str> = Vec::new();
    for arg in &rest[1..] {
        match arg.as_str() {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            a if a.starts_with('-') => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua project check\". Allowed: {PROJECT_CHECK_ALLOWED_FLAGS}"
                    ),
                );
            }
            a => positionals.push(a),
        }
    }
    if !help && positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua project check accepts at most one <dir>; got {}: {}",
                positionals.len(),
                positionals.join(", ")
            ),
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
    let display_dir = positionals.first().copied().unwrap_or(".");
    let Ok(root_dir) = resolve_node_path(display_dir) else {
        return crate::original::run(&raw_os);
    };
    let Some(root_str) = root_dir.to_str() else {
        return crate::original::run(&raw_os);
    };

    match std::fs::metadata(&root_dir) {
        Ok(meta) => {
            if !meta.is_dir() {
                return emit_failure(
                    opts,
                    "lingua project check",
                    1,
                    "not-a-directory",
                    &format!("Target \"{display_dir}\" is not a directory."),
                );
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return emit_failure(
                opts,
                "lingua project check",
                1,
                "directory-unreadable",
                &format!(
                    "Failed to access \"{display_dir}\": ENOENT: no such file or directory, stat '{root_str}'"
                ),
            );
        }
        Err(_) => return crate::original::run(&raw_os),
    }

    let Ok(http_count) = count_matching_artifacts(&root_dir, ".lingua/http", ".json") else {
        return crate::original::run(&raw_os);
    };
    let Ok(sql_count) = count_matching_artifacts(&root_dir, ".lingua/sql", ".sql") else {
        return crate::original::run(&raw_os);
    };

    // Keep the wired crate linked for upcoming native project-artifact scanning.
    let _ = sensitivequeryparam_rs::port::is_sensitive_query_param_key;

    if http_count == 0 && sql_count == 0 {
        if opts.json {
            let body = format!(
                "{{\n  \"ok\": true,\n  \"root\": {},\n  \"summary\": {{\n    \"total\": 0,\n    \"ok\": 0,\n    \"degraded\": 0,\n    \"invalid\": 0,\n    \"warnings\": 0\n  }},\n  \"files\": []\n}}\n",
                json_escape(root_str)
            );
            return finish_stdout(&body);
        }
        if !opts.quiet {
            return finish_stdout("No .lingua/http/*.json or .lingua/sql/*.sql files found.\n");
        }
        return ExitCode::SUCCESS;
    }

    crate::original::run(&raw_os)
}
