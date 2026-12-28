//! The Rust port of `src/shared/windowsCmdShim.ts`.

#![forbid(unsafe_code)]

const FORBIDDEN_TOKEN_ERROR: &str =
    "Error: Windows command shim arguments cannot contain CR, LF, or NUL bytes.";
const CMD_META: &str = "()[]%!^\"`<>&|;,= \t*?";

fn is_safe_str(value: &str) -> bool {
    !value.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0'))
}

fn assert_safe_token(value: &str) -> Result<(), String> {
    if is_safe_str(value) {
        Ok(())
    } else {
        Err(FORBIDDEN_TOKEN_ERROR.to_string())
    }
}

fn escape_meta(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if CMD_META.contains(ch) {
            out.push('^');
        }
        out.push(ch);
    }
    out
}

fn escape_argument(argument: &str) -> Result<String, String> {
    assert_safe_token(argument)?;
    let mut quoted = String::with_capacity(argument.len() + 2);
    quoted.push('"');
    let mut backslashes = 0usize;
    for ch in argument.chars() {
        if ch == '\\' {
            backslashes += 1;
            continue;
        }
        let repeat = if ch == '"' {
            backslashes * 2 + 1
        } else {
            backslashes
        };
        for _ in 0..repeat {
            quoted.push('\\');
        }
        quoted.push(ch);
        backslashes = 0;
    }
    for _ in 0..(backslashes * 2) {
        quoted.push('\\');
    }
    quoted.push('"');
    // Twice: once for the cmd.exe /c line, once for the shim's own %* expansion.
    Ok(escape_meta(&escape_meta(&quoted)))
}

/// Port of `isCmdShimSafeArgument` (`src/shared/windowsCmdShim.ts:5`).
pub fn is_cmd_shim_safe_argument(value: String) -> Result<bool, String> {
    Ok(is_safe_str(&value))
}

/// Port of `cmdShimVerbatimArgs` (`src/shared/windowsCmdShim.ts:27`).
pub fn cmd_shim_verbatim_args(shim_path: String, args: Vec<String>) -> Result<Vec<String>, String> {
    assert_safe_token(&shim_path)?;
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(escape_meta(&shim_path));
    for arg in &args {
        parts.push(escape_argument(arg)?);
    }
    Ok(vec![
        "/d".to_string(),
        "/s".to_string(),
        "/c".to_string(),
        format!("\"{}\"", parts.join(" ")),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_escapes_cmd_shim_tokens() {
        assert!(is_cmd_shim_safe_argument("hello world".into()).unwrap());
        assert!(!is_cmd_shim_safe_argument("a\nb".into()).unwrap());
        assert!(!is_cmd_shim_safe_argument("a\rb".into()).unwrap());
        assert!(!is_cmd_shim_safe_argument("a\0b".into()).unwrap());
        let out = cmd_shim_verbatim_args(
            "C:\\Program Files\\tool.cmd".into(),
            vec!["a & b".into(), "quote\"here\\".into()],
        )
        .unwrap();
        assert_eq!(&out[..3], ["/d", "/s", "/c"]);
        assert!(out[3].starts_with("\"C:\\Program^ Files\\tool.cmd "));
        assert_eq!(
            cmd_shim_verbatim_args("bad\n.cmd".into(), vec![]).unwrap_err(),
            FORBIDDEN_TOKEN_ERROR
        );
        assert_eq!(
            cmd_shim_verbatim_args("ok.cmd".into(), vec!["x\0y".into()]).unwrap_err(),
            FORBIDDEN_TOKEN_ERROR
        );
    }
}
