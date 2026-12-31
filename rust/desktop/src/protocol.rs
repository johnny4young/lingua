use std::fs;
use std::path::{Path, PathBuf};

use url::Url;

pub const DESKTOP_RENDERER_SCHEME: &str = "app";
pub const DESKTOP_RENDERER_HOST: &str = "lingua";
pub const RENDERER_ENTRY_URL: &str = "app://lingua/index.html";
pub const INTERNAL_PREFIX: &str = "/.lingua/";
pub const BLANK_DOCUMENT_PATH: &str = "/.lingua/blank.html";
pub const BLANK_DOCUMENT_HTML: &[u8] = b"<!doctype html><meta charset=\"utf-8\"><title></title>";

pub const RUNTIME_WORKER_CSP: &str = "default-src 'none'; script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self' blob: data: https: wss: http: ws:; font-src 'self' data: blob:; worker-src 'self' blob:";
pub const SQL_WORKER_CSP: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' blob: data: https: wss: http: ws:";
pub const TOOLING_WORKER_CSP: &str = "default-src 'none'; script-src 'self'; connect-src 'self'";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub csp: Option<&'static str>,
    pub body: Vec<u8>,
}

/// Normalize the custom protocol request URI into a decoded path inside the renderer origin.
/// Supports `app://lingua/...` (macOS/Linux) and `http(s)://app.localhost/...` (Windows WebView2).
fn extract_request_pathname(request_url: &str) -> Option<String> {
    let parsed = Url::parse(request_url).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }

    let raw_path = match parsed.scheme() {
        DESKTOP_RENDERER_SCHEME => {
            // wry turns `http://app.localhost/` back into `app://localhost/` on Windows.
            let host = parsed.host_str()?;
            let is_webview2_host = cfg!(any(windows, test)) && host == "localhost";
            if host != DESKTOP_RENDERER_HOST && !is_webview2_host {
                return None;
            }
            parsed.path().to_string()
        }
        "http" | "https" => {
            let host = parsed.host_str()?;
            if host != "app.localhost" {
                return None;
            }
            let p = parsed.path();
            if let Some(stripped) = p.strip_prefix("/lingua/") {
                format!("/{stripped}")
            } else if p == "/lingua" {
                "/".to_string()
            } else {
                p.to_string()
            }
        }
        _ => return None,
    };

    percent_decode_utf8(&raw_path)
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = from_hex(bytes[i + 1])?;
            let lo = from_hex(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(crate) fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Resolve a request URL to a canonical regular file inside `renderer_root`,
/// enforcing the same path-traversal and Windows ADS guards as `src/main/rendererProtocol.ts`.
pub fn resolve_renderer_asset_path(
    renderer_root: &Path,
    request_url: &str,
) -> Option<(PathBuf, String)> {
    let pathname = extract_request_pathname(request_url)?;
    if pathname.contains('\0') || pathname.contains('\\') || pathname.starts_with(INTERNAL_PREFIX) {
        return None;
    }

    // Windows opens `x.js.`, `x.js `, and `x.js::$DATA` as `x.js`, which would dodge worker CSP.
    for segment in pathname.split('/') {
        if segment == ".."
            || segment.ends_with('.')
            || segment.ends_with(' ')
            || segment.contains(':')
        {
            return None;
        }
    }

    let rel_str = if pathname == "/" || pathname.is_empty() {
        "index.html".to_string()
    } else {
        pathname.trim_start_matches('/').to_string()
    };

    if rel_str.is_empty() {
        return None;
    }

    let canonical_root = fs::canonicalize(renderer_root).ok()?;
    let candidate = canonical_root.join(&rel_str);
    if !candidate.starts_with(&canonical_root) {
        return None;
    }
    let canonical_candidate = fs::canonicalize(&candidate).ok()?;

    if canonical_candidate == canonical_root || !canonical_candidate.starts_with(&canonical_root) {
        return None;
    }
    if !canonical_candidate.is_file() {
        return None;
    }

    let rel_path = canonical_candidate
        .strip_prefix(&canonical_root)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");

    Some((canonical_candidate, rel_path))
}

/// Return the worker CSP header for a served file (relative path with `/` separators),
/// mirroring `src/main/workerCsp.ts`.
pub fn worker_script_csp(relative_path: &str) -> Option<&'static str> {
    let lower = relative_path.to_ascii_lowercase();
    if !(lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs")) {
        return None;
    }

    if let Some(rest) = lower.strip_prefix("assets/")
        && !rest.contains('/')
        && let Some(stem) = rest.strip_suffix(".js")
        && let Some((entry_name, hash)) = stem.rsplit_once('-')
        && hash.len() == 8
        && hash
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        let policy = match entry_name {
            "js-worker" | "python-worker" | "ruby-worker" | "go-worker" => RUNTIME_WORKER_CSP,
            "duckdb-browser-eh.worker" => SQL_WORKER_CSP,
            "editor.worker"
            | "json.worker"
            | "css.worker"
            | "html.worker"
            | "ts.worker"
            | "utility-compute-worker" => TOOLING_WORKER_CSP,
            _ => RUNTIME_WORKER_CSP,
        };
        return Some(policy);
    }

    Some(RUNTIME_WORKER_CSP)
}

pub fn mime_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("txt" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn handle_protocol_request(
    renderer_root: &Path,
    method: &str,
    request_url: &str,
) -> ProtocolResponse {
    let is_head = match method {
        "GET" => false,
        "HEAD" => true,
        _ => {
            return ProtocolResponse {
                status: 405,
                content_type: "text/plain; charset=utf-8",
                csp: None,
                body: Vec::new(),
            };
        }
    };

    if let Some(pathname) = extract_request_pathname(request_url)
        && pathname == BLANK_DOCUMENT_PATH
    {
        return ProtocolResponse {
            status: 200,
            content_type: "text/html; charset=utf-8",
            csp: None,
            body: if is_head {
                Vec::new()
            } else {
                BLANK_DOCUMENT_HTML.to_vec()
            },
        };
    }

    let Some((file_path, rel_path)) = resolve_renderer_asset_path(renderer_root, request_url)
    else {
        return ProtocolResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            csp: None,
            body: Vec::new(),
        };
    };

    let body = if is_head {
        Vec::new()
    } else {
        match fs::read(&file_path) {
            Ok(bytes) => bytes,
            Err(_) => {
                return ProtocolResponse {
                    status: 404,
                    content_type: "text/plain; charset=utf-8",
                    csp: None,
                    body: Vec::new(),
                };
            }
        }
    };

    ProtocolResponse {
        status: 200,
        content_type: mime_type_for_path(&file_path),
        csp: worker_script_csp(&rel_path),
        body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_renderer() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lingua-desktop-proto-{nanos}"));
        fs::create_dir_all(dir.join("assets")).expect("create assets dir");
        fs::write(dir.join("index.html"), b"<html><body>Lingua</body></html>").expect("index");
        fs::write(dir.join("assets/js-worker-Ab12Cd34.js"), b"// js worker").expect("js worker");
        fs::write(
            dir.join("assets/duckdb-browser-eh.worker-Zx98Yv76.js"),
            b"// sql worker",
        )
        .expect("sql worker");
        fs::write(
            dir.join("assets/editor.worker-Aa11Bb22.js"),
            b"// editor worker",
        )
        .expect("editor worker");
        fs::write(dir.join("assets/app-12345678.css"), b"body{}").expect("css");
        dir
    }

    #[test]
    fn serves_index_blank_and_worker_csp_headers() {
        let root = make_temp_renderer();

        let root_resp = handle_protocol_request(&root, "GET", "app://lingua/");
        assert_eq!(root_resp.status, 200);
        assert_eq!(root_resp.content_type, "text/html; charset=utf-8");
        assert_eq!(root_resp.csp, None);
        assert!(root_resp.body.starts_with(b"<html>"));

        let blank_resp = handle_protocol_request(&root, "GET", "app://lingua/.lingua/blank.html");
        assert_eq!(blank_resp.status, 200);
        assert_eq!(blank_resp.body, BLANK_DOCUMENT_HTML);

        let js_worker =
            handle_protocol_request(&root, "GET", "app://lingua/assets/js-worker-Ab12Cd34.js");
        assert_eq!(js_worker.status, 200);
        assert_eq!(js_worker.csp, Some(RUNTIME_WORKER_CSP));

        let sql_worker = handle_protocol_request(
            &root,
            "GET",
            "app://lingua/assets/duckdb-browser-eh.worker-Zx98Yv76.js",
        );
        assert_eq!(sql_worker.status, 200);
        assert_eq!(sql_worker.csp, Some(SQL_WORKER_CSP));

        let editor_worker = handle_protocol_request(
            &root,
            "GET",
            "app://lingua/assets/editor.worker-Aa11Bb22.js",
        );
        assert_eq!(editor_worker.status, 200);
        assert_eq!(editor_worker.csp, Some(TOOLING_WORKER_CSP));

        let css_resp =
            handle_protocol_request(&root, "GET", "app://lingua/assets/app-12345678.css");
        assert_eq!(css_resp.status, 200);
        assert_eq!(css_resp.content_type, "text/css; charset=utf-8");
        assert_eq!(css_resp.csp, None);

        let head_resp = handle_protocol_request(&root, "HEAD", "app://lingua/index.html");
        assert_eq!(head_resp.status, 200);
        assert!(head_resp.body.is_empty());

        let post_resp = handle_protocol_request(&root, "POST", "app://lingua/index.html");
        assert_eq!(post_resp.status, 405);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_traversal_credentials_internal_prefix_and_windows_ads() {
        let root = make_temp_renderer();

        let with_userinfo = format!("app://demo{}@lingua/index.html", ":example");
        for bad_url in [
            "app://lingua/../etc/passwd",
            "app://lingua/%2e%2e/etc/passwd",
            "app://lingua/assets/js-worker-Ab12Cd34.js.",
            "app://lingua/assets/js-worker-Ab12Cd34.js%20",
            "app://lingua/assets/js-worker-Ab12Cd34.js::$DATA",
            "app://lingua/.lingua/secret.html",
            with_userinfo.as_str(),
            "app://other-host/index.html",
            "app://lingua/assets",
            "app://lingua/index.html%00.js",
            "http://app.localhost/%5c%5cattacker.com%5cshare%5cx",
            "app://lingua/%5cWindows%5cwin.ini",
        ] {
            let resp = handle_protocol_request(&root, "GET", bad_url);
            assert_eq!(resp.status, 404, "expected 404 for {bad_url}");
        }

        // Mixed-case worker paths must still resolve to their exact narrow CSP.
        assert_eq!(
            worker_script_csp("Assets/editor.worker-Aa11Bb22.Js"),
            Some(TOOLING_WORKER_CSP)
        );
        assert_eq!(
            worker_script_csp("ASSETS/duckdb-browser-eh.worker-Zx98Yv76.JS"),
            Some(SQL_WORKER_CSP)
        );

        // Windows WebView2 localhost mapping works too.
        let win_resp = handle_protocol_request(&root, "GET", "http://app.localhost/index.html");
        assert_eq!(win_resp.status, 200);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn serves_the_url_webview2_hands_back_to_the_handler() {
        let root = make_temp_renderer();
        let resp = handle_protocol_request(&root, "GET", "app://localhost/index.html");
        assert_eq!(resp.status, 200);
        let resp = handle_protocol_request(&root, "GET", "app://elsewhere/index.html");
        assert_eq!(resp.status, 404);
        let _ = fs::remove_dir_all(&root);
    }
}
