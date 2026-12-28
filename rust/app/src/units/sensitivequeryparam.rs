//! Glue from the front door to `sensitivequeryparam-rs`: owns `lingua project`
//! argument validation, `--help`, directory access checks, and empty-workspace
//! reporting in pure Rust, delegating non-empty `.lingua/` validation to the original.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::Path;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, json_escape,
    neutralize_control_characters, render_cli_help, render_cli_notice, render_cli_success,
    resolve_node_path, sniff_output_options,
};

const PROJECT_CHECK_ALLOWED_FLAGS: &str = "--json, --quiet, --color, --help";
const MAX_SQL_QUERY_BYTES: usize = 256 * 1024;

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
            matched.push(name_str.to_string());
            continue;
        }
        if ft.is_symlink() {
            // Mirror `listArtifactFiles`: skip symlinks to directories, keep broken symlinks.
            match std::fs::metadata(entry.path()) {
                Ok(meta) if meta.is_dir() => {}
                _ => matched.push(name_str.to_string()),
            }
        }
    }
    // Match JS `localeCompare` ordering for ASCII names (`a`, `b`, `B`, `C`).
    matched.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| b.cmp(a))
    });
    Ok(matched)
}

fn is_js_ws(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

fn may_contain_secret_literal(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "bearer ",
        "eyj",
        "password",
        "passwd",
        "secret",
        "token",
        "apikey",
        "api_key",
        "api-key",
        "credential",
        "authorization",
        "cookie",
        "ghp_",
        "sk-",
        "://",
        "identified by",
        "access_key",
        "private_key",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// Conservative SQL guard: delegate any SQL containing quoted strings, dollar
/// quotes, assignments, function calls, or secret-like words to Node so
/// `redactSqlSecretsOnAnyEngine` never misses a `secret-literal` warning.
fn sql_requires_full_secret_scan(raw: &str) -> bool {
    raw.contains('\'')
        || raw.contains('"')
        || raw.contains('$')
        || raw.contains('=')
        || raw.contains('(')
        || may_contain_secret_literal(raw)
}

fn is_valid_project_sql(raw: &str) -> bool {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut idx = 0usize;
    if lines
        .first()
        .is_some_and(|l| l.trim_matches(is_js_ws) == "-- lingua-sql-v1")
    {
        idx = 1;
        while idx < lines.len() {
            let line = lines[idx];
            if line.starts_with("-- name:") || line.starts_with("-- folder:") {
                idx += 1;
                continue;
            }
            break;
        }
    }
    let sql = lines[idx..].join("\n");
    let trimmed = sql.trim_matches(is_js_ws);
    !trimmed.is_empty() && trimmed.len() <= MAX_SQL_QUERY_BYTES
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

    let Ok(http_files) = list_matching_artifacts(&root_dir, ".lingua/http", ".json") else {
        return crate::original::run(&raw_os);
    };
    let Ok(sql_files) = list_matching_artifacts(&root_dir, ".lingua/sql", ".sql") else {
        return crate::original::run(&raw_os);
    };

    // Keep the wired crate linked for upcoming native project-artifact scanning.
    let _ = sensitivequeryparam_rs::port::is_sensitive_query_param_key;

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

    // Handle unambiguous invalid HTTP JSON and clean SQL files natively; delegate
    // valid HTTP JSON schemas or potential secret literals to the original.
    struct FileReport {
        path: String,
        kind: &'static str,
        status: &'static str,
        error: Option<&'static str>,
    }

    let mut reports: Vec<FileReport> = Vec::with_capacity(http_files.len() + sql_files.len());
    for name in &http_files {
        let abs = root_dir.join(".lingua/http").join(name);
        let Ok(raw) = std::fs::read_to_string(&abs) else {
            return crate::original::run(&raw_os);
        };
        if may_contain_secret_literal(&raw) {
            return crate::original::run(&raw_os);
        }
        if crate::js_json::check_json_syntax_v8(&raw).is_ok() {
            return crate::original::run(&raw_os);
        }
        reports.push(FileReport {
            path: format!(".lingua/http/{name}"),
            kind: "http",
            status: "invalid",
            error: Some("Invalid JSON syntax"),
        });
    }
    for name in &sql_files {
        let abs = root_dir.join(".lingua/sql").join(name);
        let Ok(raw) = std::fs::read_to_string(&abs) else {
            return crate::original::run(&raw_os);
        };
        if sql_requires_full_secret_scan(&raw) {
            return crate::original::run(&raw_os);
        }
        if is_valid_project_sql(&raw) {
            reports.push(FileReport {
                path: format!(".lingua/sql/{name}"),
                kind: "sql",
                status: "ok",
                error: None,
            });
        } else {
            reports.push(FileReport {
                path: format!(".lingua/sql/{name}"),
                kind: "sql",
                status: "invalid",
                error: Some("SQL file contains no query statement"),
            });
        }
    }

    let ok_count = reports.iter().filter(|r| r.status == "ok").count();
    let invalid_count = reports.iter().filter(|r| r.status == "invalid").count();
    let all_ok = invalid_count == 0;

    if opts.json {
        let files_json: Vec<serde_json::Value> = reports
            .iter()
            .map(|r| {
                let mut m = serde_json::Map::new();
                m.insert("path".to_string(), serde_json::json!(r.path));
                m.insert("kind".to_string(), serde_json::json!(r.kind));
                m.insert("status".to_string(), serde_json::json!(r.status));
                if let Some(err) = r.error {
                    m.insert("error".to_string(), serde_json::json!(err));
                }
                m.insert("warnings".to_string(), serde_json::json!([]));
                serde_json::Value::Object(m)
            })
            .collect();
        let report = serde_json::json!({
            "ok": all_ok,
            "root": root_str,
            "summary": {
                "total": reports.len(),
                "ok": ok_count,
                "degraded": 0,
                "invalid": invalid_count,
                "warnings": 0,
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
                    .map(|e| format!(": {}", neutralize_control_characters(e)))
                    .unwrap_or_default();
                let _ = writeln!(stderr, "{tag} {safe_path}{safe_err}");
            }
        }
        let _ = writeln!(
            stdout,
            "Checked {} file(s): {ok_count} ok, 0 degraded, {invalid_count} invalid, 0 warning(s).",
            reports.len()
        );
    }

    if all_ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}
