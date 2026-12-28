//! Glue from the front door to `sensitivequeryparam-rs` + `project_check`: owns
//! `lingua project check` completely in pure Rust (HTTP schema diagnostics,
//! degraded block reporting, HTTP & SQL secret-literal detection, JSON & human output).

use std::io::ErrorKind;
use std::path::Path;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, json_escape,
    neutralize_control_characters, render_cli_help, render_cli_notice, render_cli_success,
    resolve_node_path, sniff_output_options,
};
use crate::cli::project_check::{
    detect_project_http_secret_literals, detect_project_sql_secret_literals, is_valid_project_sql,
    parse_project_http_request_with_diagnostics,
};

const PROJECT_CHECK_ALLOWED_FLAGS: &str = "--json, --quiet, --color, --help";

fn format_fs_error(op: &str, path: &Path, err: &std::io::Error) -> String {
    let p = path.display();
    match err.kind() {
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, {op} '{p}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, {op} '{p}'"),
        ErrorKind::NotADirectory => format!("ENOTDIR: not a directory, {op} '{p}'"),
        ErrorKind::IsADirectory => format!("EISDIR: illegal operation on a directory, {op}"),
        _ => err.to_string(),
    }
}

fn list_matching_artifacts(
    root: &Path,
    sub: &str,
    ext: &str,
) -> Result<Vec<String>, std::io::Error> {
    let dir = root.join(sub);
    let entries = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err),
    };
    let mut matched = Vec::new();
    for entry_res in entries {
        let entry = entry_res?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.to_ascii_lowercase().ends_with(ext) {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_dir() {
            continue;
        }
        if ft.is_file() {
            matched.push(name_str.into_owned());
            continue;
        }
        if ft.is_symlink() {
            match std::fs::metadata(entry.path()) {
                Ok(meta) if meta.is_dir() => {}
                _ => matched.push(name_str.into_owned()),
            }
        }
    }
    matched.sort_by(|a, b| crate::cli::utility_adapters_extra::compare_en_locale(a, b));
    Ok(matched)
}

struct FileReport {
    path: String,
    kind: &'static str,
    status: &'static str,
    error: Option<String>,
    dropped: Option<Vec<&'static str>>,
    warnings: Vec<String>,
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
    if args.first().map(String::as_str) != Some("project") {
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
    let root_dir = match resolve_node_path(display_dir) {
        Ok(dir) => dir,
        Err(err) => {
            return emit_failure(
                opts,
                "lingua project check",
                1,
                "directory-unreadable",
                &format!("Failed to access \"{display_dir}\": {err}"),
            );
        }
    };
    let root_owned = root_dir.to_string_lossy().into_owned();
    let root_str = root_owned.as_str();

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
        Err(err) => {
            return emit_failure(
                opts,
                "lingua project check",
                1,
                "directory-unreadable",
                &format!(
                    "Failed to access \"{display_dir}\": {}",
                    format_fs_error("stat", &root_dir, &err)
                ),
            );
        }
    }

    let http_files = match list_matching_artifacts(&root_dir, ".lingua/http", ".json") {
        Ok(list) => list,
        Err(err) => {
            return emit_failure(
                opts,
                "lingua project check",
                1,
                "directory-unreadable",
                &format!(
                    "Failed to scan .lingua/ folders: {}",
                    format_fs_error("scandir", &root_dir.join(".lingua/http"), &err)
                ),
            );
        }
    };
    let sql_files = match list_matching_artifacts(&root_dir, ".lingua/sql", ".sql") {
        Ok(list) => list,
        Err(err) => {
            return emit_failure(
                opts,
                "lingua project check",
                1,
                "directory-unreadable",
                &format!(
                    "Failed to scan .lingua/ folders: {}",
                    format_fs_error("scandir", &root_dir.join(".lingua/sql"), &err)
                ),
            );
        }
    };

    if http_files.is_empty() && sql_files.is_empty() {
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

    let mut reports: Vec<FileReport> = Vec::with_capacity(http_files.len() + sql_files.len());
    for name in &http_files {
        let rel_path = format!(".lingua/http/{name}");
        let abs = root_dir.join(".lingua/http").join(name);
        let raw = match std::fs::read(&abs) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(err) => {
                reports.push(FileReport {
                    path: rel_path,
                    kind: "http",
                    status: "invalid",
                    error: Some(format!(
                        "Failed to read file: {}",
                        format_fs_error("open", &abs, &err)
                    )),
                    dropped: None,
                    warnings: Vec::new(),
                });
                continue;
            }
        };
        let diag = parse_project_http_request_with_diagnostics(&raw);
        let warnings = detect_project_http_secret_literals(&raw);
        if !diag.valid_request {
            reports.push(FileReport {
                path: rel_path,
                kind: "http",
                status: "invalid",
                error: Some(
                    diag.error
                        .unwrap_or("Invalid HTTP request definition")
                        .to_string(),
                ),
                dropped: None,
                warnings,
            });
        } else if !diag.dropped.is_empty() {
            let err_msg = format!(
                "Invalid optional fields would be dropped on import: {}",
                diag.dropped.join(", ")
            );
            reports.push(FileReport {
                path: rel_path,
                kind: "http",
                status: "degraded",
                error: Some(err_msg),
                dropped: Some(diag.dropped),
                warnings,
            });
        } else {
            reports.push(FileReport {
                path: rel_path,
                kind: "http",
                status: "ok",
                error: None,
                dropped: None,
                warnings,
            });
        }
    }

    for name in &sql_files {
        let rel_path = format!(".lingua/sql/{name}");
        let abs = root_dir.join(".lingua/sql").join(name);
        let raw = match std::fs::read(&abs) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(err) => {
                reports.push(FileReport {
                    path: rel_path,
                    kind: "sql",
                    status: "invalid",
                    error: Some(format!(
                        "Failed to read file: {}",
                        format_fs_error("open", &abs, &err)
                    )),
                    dropped: None,
                    warnings: Vec::new(),
                });
                continue;
            }
        };
        let valid = is_valid_project_sql(&raw);
        let warnings: Vec<String> = detect_project_sql_secret_literals(&raw)
            .into_iter()
            .map(str::to_string)
            .collect();
        if !valid {
            reports.push(FileReport {
                path: rel_path,
                kind: "sql",
                status: "invalid",
                error: Some("SQL file contains no query statement".to_string()),
                dropped: None,
                warnings,
            });
        } else {
            reports.push(FileReport {
                path: rel_path,
                kind: "sql",
                status: "ok",
                error: None,
                dropped: None,
                warnings,
            });
        }
    }

    let ok_count = reports.iter().filter(|r| r.status == "ok").count();
    let degraded_count = reports.iter().filter(|r| r.status == "degraded").count();
    let invalid_count = reports.iter().filter(|r| r.status == "invalid").count();
    let warning_count: usize = reports.iter().map(|r| r.warnings.len()).sum();
    let all_ok = invalid_count == 0 && degraded_count == 0;

    if opts.json {
        let files_json: Vec<serde_json::Value> = reports
            .iter()
            .map(|r| {
                let mut m = serde_json::Map::new();
                m.insert("path".to_string(), serde_json::json!(r.path));
                m.insert("kind".to_string(), serde_json::json!(r.kind));
                m.insert("status".to_string(), serde_json::json!(r.status));
                if let Some(dropped) = &r.dropped {
                    m.insert("dropped".to_string(), serde_json::json!(dropped));
                }
                if let Some(err) = &r.error {
                    m.insert("error".to_string(), serde_json::json!(err));
                }
                let warn_arr: Vec<serde_json::Value> = r
                    .warnings
                    .iter()
                    .map(|detail| {
                        serde_json::json!({
                            "code": "secret-literal",
                            "detail": detail,
                        })
                    })
                    .collect();
                m.insert("warnings".to_string(), serde_json::Value::Array(warn_arr));
                serde_json::Value::Object(m)
            })
            .collect();
        let report = serde_json::json!({
            "ok": all_ok,
            "root": root_str,
            "summary": {
                "total": reports.len(),
                "ok": ok_count,
                "degraded": degraded_count,
                "invalid": invalid_count,
                "warnings": warning_count,
            },
            "files": files_json,
        });
        let body = serde_json::to_string_pretty(&report).unwrap_or_default();
        let _ = finish_stdout(&format!("{body}\n"));
        return if all_ok {
            ExitCode::SUCCESS
        } else {
            ExitCode::from(1)
        };
    }

    if !opts.quiet {
        use std::io::Write;
        let mut stdout = std::io::stdout().lock();
        let mut stderr = std::io::stderr().lock();
        for r in &reports {
            let safe_path = neutralize_control_characters(&r.path);
            if r.status == "ok" {
                let ok_tag = render_cli_success(opts.color, "ok");
                let _ = writeln!(stdout, "{ok_tag}       {safe_path}");
            } else {
                let padded = format!("{:<8}", r.status);
                let tag = render_cli_notice(opts.color, &padded, false);
                let safe_err = r
                    .error
                    .as_deref()
                    .map(|e| format!(": {}", neutralize_control_characters(e)))
                    .unwrap_or_default();
                let _ = writeln!(stderr, "{tag} {safe_path}{safe_err}");
            }
            for detail in &r.warnings {
                let warn_tag = render_cli_notice(opts.color, "warn[secret-literal]", false);
                let _ = writeln!(
                    stderr,
                    "  {warn_tag} {}",
                    neutralize_control_characters(detail)
                );
            }
        }
        let _ = writeln!(
            stdout,
            "Checked {} file(s): {ok_count} ok, {degraded_count} degraded, {invalid_count} invalid, {warning_count} warning(s).",
            reports.len()
        );
    }

    if all_ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}
