//! Guided, idempotent shell-completion installation for the headless CLI
//! (`lingua completion` / `lingua completion install`).

use std::io::{BufRead, ErrorKind, IsTerminal, Write};
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;

use crate::cli::cli_io::{ColorMode, OutputOpts, emit_failure, write_stdout_raw};
use crate::cli::completion_render::render_completion;

const ZSH_BLOCK_START: &str = "# >>> lingua completion >>>";
const ZSH_BLOCK_END: &str = "# <<< lingua completion <<<";
const ZSH_BLOCK: &str = "# >>> lingua completion >>>\nfpath=(\"${ZDOTDIR:-$HOME}/.zfunc\" $fpath)\nautoload -Uz compinit\ncompinit\n# <<< lingua completion <<<";

const SHELLS: &[&str] = &["bash", "zsh", "fish"];

struct CompletionTarget {
    shell: &'static str,
    completion_path: PathBuf,
    activation_path: Option<PathBuf>,
    current: bool,
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `c_path` is a valid NUL-terminated path passed to POSIX `access(2)`.
        unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn shell_from_executable(executable: Option<&str>) -> Option<&'static str> {
    let exec = executable?;
    let name = Path::new(exec).file_name()?.to_str()?;
    SHELLS.iter().copied().find(|&s| s == name)
}

#[cfg(unix)]
fn unix_passwd_homedir() -> Option<String> {
    use std::ffi::CStr;
    // SAFETY: `getpwuid(getuid())` is read before spawning threads and copied immediately.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return None;
        }
        CStr::from_ptr((*pw).pw_dir)
            .to_str()
            .ok()
            .map(str::to_string)
    }
}

fn resolve_home() -> String {
    match std::env::var("HOME") {
        // Mirror Node `os.homedir()`: explicit `HOME=""` yields `""`, unset falls back to passwd.
        Ok(val) => val,
        Err(_) => {
            #[cfg(unix)]
            if let Some(dir) = unix_passwd_homedir() {
                return dir;
            }
            non_empty_env("USERPROFILE").unwrap_or_default()
        }
    }
}

/// Lexical equivalent of Node's `path.join(base, rel)` (collapses `//`, `.`, `..`).
fn node_path_join(base: &str, rel: &str) -> PathBuf {
    let raw = if base.is_empty() {
        PathBuf::from(rel)
    } else {
        Path::new(base).join(rel)
    };
    let mut parts: Vec<Component<'_>> = Vec::new();
    for comp in raw.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir) => {}
                _ => parts.push(comp),
            },
            other => parts.push(other),
        }
    }
    let mut out = PathBuf::new();
    for p in parts {
        out.push(p.as_os_str());
    }
    out
}

fn completion_paths_for_shell(shell: &'static str) -> (PathBuf, Option<PathBuf>) {
    let home = resolve_home();
    match shell {
        "bash" => {
            let data_home = non_empty_env("XDG_DATA_HOME").unwrap_or_else(|| {
                node_path_join(&home, ".local/share")
                    .to_string_lossy()
                    .into_owned()
            });
            (
                node_path_join(&data_home, "bash-completion/completions/lingua"),
                None,
            )
        }
        "zsh" => {
            let zsh_home = non_empty_env("ZDOTDIR").unwrap_or(home);
            (
                node_path_join(&zsh_home, ".zfunc/_lingua"),
                Some(node_path_join(&zsh_home, ".zshrc")),
            )
        }
        "fish" => {
            let config_home = non_empty_env("XDG_CONFIG_HOME").unwrap_or_else(|| {
                node_path_join(&home, ".config")
                    .to_string_lossy()
                    .into_owned()
            });
            (
                node_path_join(&config_home, "fish/completions/lingua.fish"),
                None,
            )
        }
        _ => (PathBuf::from(home), None),
    }
}

fn resolve_executable(shell: &'static str) -> Option<PathBuf> {
    if let Some(current_shell_path) = non_empty_env("SHELL")
        && shell_from_executable(Some(&current_shell_path)) == Some(shell)
    {
        let p = PathBuf::from(&current_shell_path);
        if is_executable(&p) {
            return Some(p);
        }
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(shell);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn detect_completion_targets() -> Vec<CompletionTarget> {
    let current_shell_env = non_empty_env("SHELL");
    let current_shell = shell_from_executable(current_shell_env.as_deref());
    let mut targets = Vec::new();
    for &shell in SHELLS {
        if resolve_executable(shell).is_none() {
            continue;
        }
        let (completion_path, activation_path) = completion_paths_for_shell(shell);
        targets.push(CompletionTarget {
            shell,
            completion_path,
            activation_path,
            current: current_shell == Some(shell),
        });
    }
    targets
}

fn render_plan(targets: &[CompletionTarget]) -> String {
    let mut lines = vec!["Lingua detected these supported shells:".to_string()];
    for target in targets {
        let marker = if target.current {
            "\u{25CF}"
        } else {
            "\u{25CB}"
        };
        let suffix = if target.current { " (current)" } else { "" };
        lines.push(format!("  {marker} {}{suffix}", target.shell));
        lines.push(format!(
            "    completion: {}",
            target.completion_path.display()
        ));
        if let Some(ref activation) = target.activation_path {
            lines.push(format!("    activation: {}", activation.display()));
        }
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

fn ensure_zsh_activation(rc_path: &Path) -> Result<(), std::io::Error> {
    // Shell files can hold any encoding, so edit bytes and leave the rest untouched.
    let current = match std::fs::read(rc_path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(err),
    };
    let find = |from: usize, marker: &str| {
        current[from..]
            .windows(marker.len())
            .position(|window| window == marker.as_bytes())
            .map(|index| from + index)
    };
    if let Some(start) = find(0, ZSH_BLOCK_START)
        && let Some(end) = find(start, ZSH_BLOCK_END)
    {
        let rest = &current[end + ZSH_BLOCK_END.len()..];
        let updated = [&current[..start], ZSH_BLOCK.as_bytes(), rest].concat();
        if updated != current {
            std::fs::write(rc_path, updated)?;
        }
        return Ok(());
    }
    let prefix = if current.last().is_some_and(|&byte| byte != b'\n') {
        "\n"
    } else {
        ""
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(rc_path)?;
    file.write_all(format!("{prefix}{ZSH_BLOCK}\n").as_bytes())
}

fn confirm_tty(message: &str) -> Result<Option<bool>, String> {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Ok(None);
    }
    {
        let mut stdout = std::io::stdout().lock();
        stdout
            .write_all(format!("{message} [Y/n] ").as_bytes())
            .map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
    }
    let mut line = String::new();
    let bytes_read = std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    if bytes_read == 0 {
        return Err("Aborted with Ctrl+D".to_string());
    }
    let answer = line.trim().to_ascii_lowercase();
    if answer.is_empty() {
        return Ok(Some(true));
    }
    Ok(Some(answer == "y" || answer == "yes"))
}

pub fn run_completion_install(assume_yes: bool, dry_run: bool, color: ColorMode) -> ExitCode {
    let output = OutputOpts {
        json: false,
        quiet: false,
        color,
    };
    let targets = detect_completion_targets();
    if targets.is_empty() {
        return emit_failure(
            output,
            "lingua completion",
            3,
            "no-supported-shells",
            "Lingua could not find bash, zsh, or fish on PATH. Install a supported shell or run `lingua completion <shell>` to print its script.",
        );
    }

    if let Err(kind) = write_stdout_raw(&render_plan(&targets)) {
        return if kind == ErrorKind::BrokenPipe {
            ExitCode::SUCCESS
        } else {
            ExitCode::from(4)
        };
    }

    if dry_run {
        return match write_stdout_raw("Dry run: no files were changed.\n") {
            Ok(()) | Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
            Err(_) => ExitCode::from(4),
        };
    }

    let shell_names: Vec<&str> = targets.iter().map(|t| t.shell).collect();
    let joined_shells = shell_names.join(", ");

    if !assume_yes {
        match confirm_tty(&format!("Install completion support for {joined_shells}?")) {
            Ok(None) => {
                return emit_failure(
                    output,
                    "lingua completion",
                    1,
                    "confirmation-required",
                    "Interactive confirmation is unavailable. Re-run `lingua completion install --yes` to approve these changes, or use `--dry-run` to inspect them.",
                );
            }
            Ok(Some(false)) => {
                return match write_stdout_raw("Cancelled. No files were changed.\n") {
                    Ok(()) | Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
                    Err(_) => ExitCode::from(4),
                };
            }
            Ok(Some(true)) => {}
            Err(detail) => {
                return emit_failure(
                    output,
                    "lingua completion",
                    2,
                    "completion-install-failed",
                    &format!("Could not install shell completion: {detail}"),
                );
            }
        }
    }

    for target in &targets {
        if let Some(parent) = target.completion_path.parent()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            return emit_failure(
                output,
                "lingua completion",
                2,
                "completion-install-failed",
                &format!("Could not install shell completion: {err}"),
            );
        }
        let script = render_completion(target.shell).unwrap_or_default();
        if let Err(err) = std::fs::write(&target.completion_path, script) {
            return emit_failure(
                output,
                "lingua completion",
                2,
                "completion-install-failed",
                &format!("Could not install shell completion: {err}"),
            );
        }
        if target.shell == "zsh"
            && let Some(ref activation) = target.activation_path
            && let Err(err) = ensure_zsh_activation(activation)
        {
            return emit_failure(
                output,
                "lingua completion",
                2,
                "completion-install-failed",
                &format!("Could not install shell completion: {err}"),
            );
        }
    }

    let summary = format!(
        "Installed completion support for {joined_shells}.\nStart a new shell session to load it.\n"
    );
    match write_stdout_raw(&summary) {
        Ok(()) | Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(4),
    }
}
