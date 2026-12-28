//! Shared CLI presentation, `--color` extraction, and broken-pipe handling
//! used by every wired command unit in `rust/app`.

use std::io::{ErrorKind, IsTerminal, Write};
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;

/// Lexical equivalent of Node's `path.resolve(raw)` without hitting the OS.
pub fn resolve_node_path(raw: &str) -> Result<PathBuf, std::io::Error> {
    let p = Path::new(raw);
    let combined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()?.join(p)
    };
    let mut normalized = PathBuf::new();
    for comp in combined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ColorMode {
    Auto,
    Always,
    Never,
}

impl ColorMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "auto" => Some(Self::Auto),
            "always" => Some(Self::Always),
            "never" => Some(Self::Never),
            _ => None,
        }
    }
}

#[derive(Clone, Copy)]
pub struct OutputOpts {
    pub json: bool,
    pub quiet: bool,
    pub color: ColorMode,
}

pub fn sniff_output_options(argv: &[String]) -> OutputOpts {
    let scan = match argv.iter().position(|a| a == "--") {
        Some(idx) => &argv[..idx],
        None => argv,
    };
    let mut color = ColorMode::Auto;
    let mut i = 0usize;
    while i < scan.len() {
        let arg = &scan[i];
        let raw = if arg == "--color" {
            let next = scan.get(i + 1).map(String::as_str);
            i += 1;
            next
        } else {
            arg.strip_prefix("--color=")
        };
        if let Some(parsed) = raw.and_then(ColorMode::parse) {
            color = parsed;
        }
        i += 1;
    }
    OutputOpts {
        json: scan.iter().any(|a| a == "--json"),
        quiet: scan.iter().any(|a| a == "--quiet"),
        color,
    }
}

pub fn extract_color_flag(argv: &[String]) -> Result<(Vec<String>, ColorMode), String> {
    let scan_limit = argv.iter().position(|a| a == "--").unwrap_or(argv.len());
    let mut retained = Vec::with_capacity(argv.len());
    let mut color = ColorMode::Auto;
    let mut seen = false;
    let mut i = 0usize;

    while i < argv.len() {
        let arg = &argv[i];
        if i >= scan_limit {
            retained.push(arg.clone());
            i += 1;
            continue;
        }
        let raw = if arg == "--color" {
            if i + 1 >= scan_limit {
                return Err("--color requires a value: auto, always, or never".to_string());
            }
            i += 1;
            Some(argv[i].as_str())
        } else {
            arg.strip_prefix("--color=")
        };

        let Some(raw_val) = raw else {
            retained.push(arg.clone());
            i += 1;
            continue;
        };
        if seen {
            return Err("--color may be specified only once".to_string());
        }
        let Some(mode) = ColorMode::parse(raw_val) else {
            let shown = if raw_val.is_empty() {
                "(empty)"
            } else {
                raw_val
            };
            return Err(format!(
                "--color expects auto|always|never; got \"{shown}\""
            ));
        };
        seen = true;
        color = mode;
        i += 1;
    }

    Ok((retained, color))
}

/// Windows consoles support colour without setting `TERM`, and Node knows it.
fn has_colors_without_term(windows: bool, term: &str) -> bool {
    windows && !term.eq_ignore_ascii_case("dumb")
}

fn node_has_colors(is_stdout: bool) -> bool {
    let is_tty = if is_stdout {
        std::io::stdout().is_terminal()
    } else {
        std::io::stderr().is_terminal()
    };
    if !is_tty {
        return false;
    }
    if let Ok(force) = std::env::var("FORCE_COLOR") {
        return matches!(force.as_str(), "" | "1" | "2" | "3")
            || force.eq_ignore_ascii_case("true");
    }
    if std::env::var_os("NODE_DISABLE_COLORS").is_some_and(|v| !v.is_empty()) {
        return false;
    }
    if std::env::var_os("COLORTERM").is_some_and(|v| !v.is_empty()) {
        return true;
    }
    if std::env::var("TERM_PROGRAM").is_ok_and(|p| {
        matches!(
            p.as_str(),
            "iTerm.app" | "Apple_Terminal" | "vscode" | "Hyper"
        )
    }) {
        return true;
    }
    let term = std::env::var("TERM").unwrap_or_default();
    if has_colors_without_term(cfg!(windows), &term) {
        return true;
    }
    if term.is_empty() {
        return false;
    }
    if term.eq_ignore_ascii_case("dumb") {
        return false;
    }
    if std::env::var_os("CI").is_some() {
        const COLOR_CI_VARS: [&str; 8] = [
            "GITHUB_ACTIONS",
            "TRAVIS",
            "CIRCLECI",
            "GITLAB_CI",
            "BUILDKITE",
            "DRONE",
            "APPVEYOR",
            "GITEA_ACTIONS",
        ];
        if !COLOR_CI_VARS
            .iter()
            .any(|var| std::env::var_os(var).is_some())
        {
            return false;
        }
    }
    let lower_term = term.to_ascii_lowercase();
    lower_term.contains("color")
        || lower_term.contains("xterm")
        || lower_term.contains("vt100")
        || lower_term.contains("rxvt")
        || lower_term.contains("screen")
        || lower_term.contains("tmux")
        || lower_term.contains("ansi")
        || lower_term.contains("cygwin")
        || lower_term.contains("linux")
}

pub fn should_use_color(mode: ColorMode, is_stdout: bool) -> bool {
    match mode {
        ColorMode::Always => true,
        ColorMode::Never => false,
        ColorMode::Auto => {
            if std::env::var_os("NO_COLOR").is_some() {
                return false;
            }
            node_has_colors(is_stdout)
        }
    }
}

pub fn render_cli_help(mode: ColorMode, help_text: &str) -> String {
    if !should_use_color(mode, true) {
        return help_text.to_string();
    }
    help_text
        .split('\n')
        .enumerate()
        .map(|(index, line)| {
            if index == 0 {
                format!("\x1b[36m{line}\x1b[0m")
            } else if matches!(
                line,
                "Usage:" | "Commands:" | "Flags:" | "Exit codes:" | "Examples:"
            ) {
                format!("\x1b[1m{line}\x1b[0m")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn render_cli_success(mode: ColorMode, text: &str) -> String {
    if !should_use_color(mode, true) {
        return text.to_string();
    }
    format!("\x1b[32m{text}\x1b[0m")
}

pub fn render_cli_notice(mode: ColorMode, text: &str, is_success: bool) -> String {
    let safe = neutralize_control_characters(text);
    if !should_use_color(mode, false) {
        return safe;
    }
    let code = if is_success { "32" } else { "33" };
    format!("\x1b[{code}m{safe}\x1b[0m")
}

pub fn neutralize_control_characters(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let code = u32::from(ch);
        let control =
            (code <= 0x1f && code != 0x0a && code != 0x09) || (0x7f..=0x9f).contains(&code);
        if control {
            out.push_str(&format!("\\x{code:02x}"));
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn write_stdout_raw(text: &str) -> Result<(), ErrorKind> {
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(text.as_bytes()).map_err(|err| err.kind())
}

pub fn finish_stdout(text: &str) -> ExitCode {
    match write_stdout_raw(text) {
        Ok(()) | Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(4),
    }
}

pub fn emit_failure(
    opts: OutputOpts,
    label: &str,
    exit_code: u8,
    reason: &str,
    detail: &str,
) -> ExitCode {
    emit_failure_with_extra(opts, label, exit_code, reason, detail, &[])
}

pub fn emit_failure_with_extra(
    opts: OutputOpts,
    label: &str,
    exit_code: u8,
    reason: &str,
    detail: &str,
    extra: &[(&str, &str)],
) -> ExitCode {
    let json_extra: Vec<(&str, serde_json::Value)> = extra
        .iter()
        .map(|&(k, v)| (k, serde_json::Value::String(v.to_string())))
        .collect();
    emit_failure_with_json_extra(opts, label, exit_code, reason, detail, &json_extra)
}

pub fn emit_failure_with_json_extra(
    opts: OutputOpts,
    label: &str,
    exit_code: u8,
    reason: &str,
    detail: &str,
    extra: &[(&str, serde_json::Value)],
) -> ExitCode {
    if opts.json {
        let mut map = serde_json::Map::new();
        map.insert("ok".to_string(), serde_json::Value::Bool(false));
        for (k, v) in extra {
            map.insert((*k).to_string(), v.clone());
        }
        map.insert(
            "reason".to_string(),
            serde_json::Value::String(reason.to_string()),
        );
        map.insert(
            "detail".to_string(),
            serde_json::Value::String(detail.to_string()),
        );
        let body = format!(
            "{}\n",
            serde_json::to_string(&serde_json::Value::Object(map)).unwrap_or_default()
        );
        return match write_stdout_raw(&body) {
            Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
            _ => ExitCode::from(exit_code),
        };
    }
    if opts.quiet {
        return ExitCode::from(exit_code);
    }
    let colored = should_use_color(opts.color, false);
    let styled_label = if colored {
        format!("\x1b[1m{label}\x1b[0m")
    } else {
        label.to_string()
    };
    let marker = if colored {
        format!("\x1b[31merror[{reason}]\x1b[0m")
    } else {
        format!("error[{reason}]")
    };
    let safe_detail = neutralize_control_characters(detail);
    let line = format!("{styled_label}: {marker}: {safe_detail}\n");
    let mut stderr = std::io::stderr().lock();
    match stderr.write_all(line.as_bytes()) {
        Err(err) if err.kind() == ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        _ => ExitCode::from(exit_code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_windows_has_colors_without_term() {
        assert!(has_colors_without_term(true, ""));
        assert!(!has_colors_without_term(true, "dumb"));
        assert!(!has_colors_without_term(false, "xterm"));
    }
}
