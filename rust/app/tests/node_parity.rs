//! Behaviors that must match the Node CLI and that the recorded fixtures cannot
//! express: live servers, open pipes, and inputs too large to store.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "lingua-parity-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, content).expect("write fixture");
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn lingua() -> Command {
    Command::new(env!("CARGO_BIN_EXE_lingua"))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn run_with_stdin(command: &mut Command, input: &[u8]) -> Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn lingua");
    let mut stdin = child.stdin.take().expect("stdin");
    let input = input.to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let output = child.wait_with_output().expect("wait for lingua");
    writer.join().expect("stdin writer");
    output
}

/// Serves one request with `respond` and yields the raw request bytes.
fn serve_once(
    respond: impl FnOnce(&mut TcpStream) + Send + 'static,
) -> (u16, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("local address").port();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept");
        let mut request = Vec::new();
        let mut chunk = [0u8; 4096];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = stream.read(&mut chunk).expect("read request");
            if n == 0 {
                break;
            }
            request.extend_from_slice(&chunk[..n]);
        }
        let _ = tx.send(text(&request).to_ascii_lowercase());
        respond(&mut stream);
    });
    (port, rx)
}

fn respond_with(headers: &str, body: Vec<u8>) -> impl FnOnce(&mut TcpStream) + Send + 'static {
    let head = format!(
        "HTTP/1.1 200 OK\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    move |stream| {
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(&body);
    }
}

fn http_run(port: u16, fields: &str, configure: impl FnOnce(&mut Command)) -> Output {
    let dir = TempDir::new();
    let file = dir.write(
        "request.json",
        format!(
            r#"{{"kind":"lingua-http-request","schemaVersion":1,"name":"Parity","url":"http://127.0.0.1:{port}/"{fields}}}"#
        ),
    );
    let mut command = lingua();
    command.args(["http", "run"]).arg(&file).arg("--json");
    configure(&mut command);
    command.output().expect("run lingua http")
}

const OK_IS_TRUE: &str = r#","method":"GET","assertions":[{"id":"a","source":"body-json","path":"ok","comparator":"equals","expected":"true","enabled":true}]"#;

#[test]
fn deeply_nested_response_does_not_abort() {
    let body = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    let (port, _) = serve_once(respond_with("", body.into_bytes()));
    let output = http_run(port, r#","method":"GET""#, |_| {});
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stderr));
}

fn assert_open_event_stream_stops_at_the_cap(coding: &str, body: Vec<u8>) {
    let head = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n{coding}connection: close\r\n\r\n"
    );
    let (port, _) = serve_once(move |stream| {
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(&body);
        // Hold the stream open until the client hangs up.
        let _ = stream.read(&mut [0u8; 1]);
    });
    let output = http_run(
        port,
        r#","method":"GET","transport":"sse","timeoutMs":4000"#,
        |_| {},
    );
    let stdout = text(&output.stdout);
    assert_eq!(output.status.code(), Some(0), "{stdout}");
    assert!(stdout.contains(r#""bodyTruncated": true"#), "{stdout}");
}

fn many_events() -> String {
    (0..1500).map(|n| format!("data: {n}\n\n")).collect()
}

#[test]
fn open_event_stream_stops_at_the_message_cap() {
    assert_open_event_stream_stops_at_the_cap("", many_events().into_bytes());
}

#[test]
fn open_compressed_event_stream_stops_at_the_message_cap() {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder
        .write_all(many_events().as_bytes())
        .expect("compress");
    encoder.flush().expect("flush gzip");
    let body = encoder.get_ref().clone();
    assert_open_event_stream_stops_at_the_cap("content-encoding: gzip\r\n", body);
}

#[test]
fn byte_order_mark_is_not_part_of_the_body() {
    let (port, _) = serve_once(respond_with("", b"\xef\xbb\xbf{\"ok\":true}".to_vec()));
    let output = http_run(port, OK_IS_TRUE, |_| {});
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
}

#[test]
fn gzip_body_without_its_trailer_is_accepted() {
    let mut body = gzip(br#"{"ok":true}"#);
    body.truncate(body.len() - 8);
    let (port, _) = serve_once(respond_with("content-encoding: gzip\r\n", body));
    let output = http_run(port, OK_IS_TRUE, |_| {});
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
}

fn gzip(data: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(data).expect("compress");
    encoder.finish().expect("finish gzip")
}

#[test]
fn body_that_is_not_in_its_declared_coding_is_an_error() {
    let with_tail = |tail: &[u8]| [&gzip(br#"{"ok":true}"#), tail].concat();
    for (coding, body, code) in [
        ("gzip", b"OK".to_vec(), 2),
        ("gzip", b"\x1f\x8b\x08\xe0".to_vec(), 2),
        ("deflate", b"xx".to_vec(), 2),
        ("br", b"OK this is a long plain body".to_vec(), 2),
        ("gzip", with_tail(b"abc"), 2),
        ("gzip", with_tail(&[0; 20]), 0),
    ] {
        let label = format!("{coding} {body:?}");
        let headers = format!("content-encoding: {coding}\r\n");
        let (port, _) = serve_once(respond_with(&headers, body));
        let output = http_run(port, r#","method":"GET""#, |_| {});
        let stdout = text(&output.stdout);
        assert_eq!(output.status.code(), Some(code), "{label}: {stdout}");
    }
}

#[test]
fn brotli_body_without_its_last_byte_is_accepted() {
    // `{"ok":true}` in Brotli, minus the final 0x03.
    let body = b"\x0b\x05\x80{\"ok\":true}".to_vec();
    let (port, _) = serve_once(respond_with("content-encoding: br\r\n", body));
    let output = http_run(port, OK_IS_TRUE, |_| {});
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
}

#[test]
fn stacked_codings_are_limited() {
    let once = gzip(b"hi");
    let headers = format!("content-encoding: {}\r\n", ["gzip"; 4_000].join(","));
    let (port, _) = serve_once(respond_with(&headers, once));
    let output = http_run(port, r#","method":"GET""#, |_| {});
    assert_eq!(output.status.code(), Some(2), "{}", text(&output.stderr));
    assert!(text(&output.stdout).contains("Too many content encodings"));
}

#[test]
fn header_value_loses_surrounding_newlines_and_stays_redacted() {
    let echo = br#"{"saw":"Bearer tok-9f3a"}"#.to_vec();
    let (port, request) = serve_once(respond_with("", echo));
    let output = http_run(
        port,
        r#","method":"GET","headers":[{"name":"Authorization","value":"Bearer {{TOKEN}}","enabled":true}]"#,
        |command| {
            command
                .args(["--var-from-env", "TOKEN"])
                .env("TOKEN", "tok-9f3a\n");
        },
    );
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
    assert!(!text(&output.stdout).contains("tok-9f3a"));
    let request = request.recv().expect("request");
    assert!(
        request.contains("authorization: bearer tok-9f3a\r\n"),
        "{request}"
    );
}

/// Runs one request that captures each `(path, target)` of `body`, with `TOKEN` as a
/// secret, and returns the `(value, masked)` pairs and the whole output.
fn run_captures(body: &str, rules: &[(&str, &str)]) -> (Vec<(String, bool)>, String) {
    let (port, _) = serve_once(respond_with("", body.as_bytes().to_vec()));
    let rules: Vec<String> = rules
        .iter()
        .map(|(path, target)| {
            format!(
                r#"{{"id":"{target}","source":"body-json","path":"{path}","targetVariable":"{target}","enabled":true}}"#
            )
        })
        .collect();
    let fields = format!(
        r#","method":"GET","headers":[{{"name":"X-Key","value":"{{{{TOKEN}}}}","enabled":true}}],"captures":[{}]"#,
        rules.join(",")
    );
    let output = http_run(port, &fields, |command| {
        command
            .args(["--var-from-env", "TOKEN"])
            .env("TOKEN", " tok-9f3a7c21\n");
    });
    let stdout = text(&output.stdout);
    assert_eq!(output.status.code(), Some(0), "{stdout}");
    let report: serde_json::Value = serde_json::from_str(&stdout).expect("JSON report");
    let captures = report["results"][0]["captures"]
        .as_array()
        .expect("captures")
        .iter()
        .map(|c| {
            let value = c["value"].as_str().expect("value").to_string();
            (value, c["masked"] == true)
        })
        .collect();
    (captures, stdout)
}

fn captured(rows: &[(&str, bool)]) -> Vec<(String, bool)> {
    rows.iter().map(|(v, m)| (v.to_string(), *m)).collect()
}

#[test]
fn captures_that_echo_a_secret_are_masked() {
    let (captures, stdout) = run_captures(
        r#"{"saw":"id-tok-9f3a7c21","session":"sess-55aa77bb","log":"sess-55aa77bb ok","id":"a1b1"}"#,
        &[
            ("log", "log_line"),
            ("saw", "seen"),
            ("session", "session_token"),
            ("id", "row"),
        ],
    );
    let expected = [
        ("<redacted> ok", true),
        ("id-<redacted>", true),
        ("[REDACTED]", true),
        ("a1b1", false),
    ];
    assert_eq!(captures, captured(&expected));
    assert!(!stdout.contains("tok-9f3a7c21") && !stdout.contains("sess-55aa77bb"));
}

#[test]
fn a_capture_equal_to_a_short_masked_one_is_masked() {
    let (captures, stdout) = run_captures(
        r#"{"otp":"482913","padded":" 482913 ","blank":" ","text":"a b"}"#,
        &[
            ("otp", "code"),
            ("padded", "copy"),
            ("otp", "login_token"),
            ("blank", "empty_token"),
            ("blank", "gap"),
            ("text", "note"),
        ],
    );
    let expected = [
        ("[REDACTED]", true),
        ("[REDACTED]", true),
        ("[REDACTED]", true),
        ("[REDACTED]", true),
        (" ", false),
        ("a b", false),
    ];
    assert_eq!(captures, captured(&expected));
    assert!(!stdout.contains("482913"), "{stdout}");
}

#[test]
fn a_short_masked_capture_leaves_longer_values_alone() {
    let (captures, _) = run_captures(
        r#"{"flag":"1","size":"1024"}"#,
        &[("flag", "flag_token"), ("size", "size")],
    );
    assert_eq!(captures, captured(&[("[REDACTED]", true), ("1024", false)]));
}

#[test]
fn a_secret_inside_a_longer_secret_leaves_nothing_behind() {
    let (port, _) = serve_once(respond_with("", b"part-one-two part-one".to_vec()));
    let output = http_run(port, r#","method":"GET""#, |command| {
        command
            .args(["--var-from-env", "SHORT", "--var-from-env", "LONG"])
            .env("SHORT", "part-one")
            .env("LONG", "part-one-two");
    });
    let stdout = text(&output.stdout);
    assert!(stdout.contains("<redacted> <redacted>"), "{stdout}");
    assert!(!stdout.contains("-two"), "{stdout}");
}

#[test]
fn bodyless_writes_send_a_zero_content_length() {
    for method in ["POST", "PUT", "PATCH"] {
        let (port, request) = serve_once(respond_with("", b"{}".to_vec()));
        let output = http_run(port, &format!(r#","method":"{method}""#), |_| {});
        assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
        let request = request.recv().expect("request");
        assert!(
            request.contains("content-length: 0\r\n") && !request.contains("transfer-encoding"),
            "{request}"
        );
    }
}

#[test]
fn deeply_nested_json_is_minified() {
    let input = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    let output = run_with_stdin(lingua().args(["utility", "json-minify"]), input.as_bytes());
    assert_eq!(output.status.code(), Some(0), "{}", text(&output.stderr));
    assert_eq!(text(&output.stdout).trim_end(), input);
}

#[test]
fn legacy_dates_follow_the_v8_year_rules() {
    for (input, expected) in [
        ("Sunday, 06-Nov-94 08:49:37 GMT", "1994-11-06T08:49:37.000Z"),
        ("06-Nov-49 GMT", "2049-11-06T00:00:00.000Z"),
        ("06-Nov-50 GMT", "1950-11-06T00:00:00.000Z"),
        ("Nov 6 0094 GMT", "1994-11-06T00:00:00.000Z"),
        ("1/2/24 GMT", "2024-01-02T00:00:00.000Z"),
        ("12/31/49 5:04 PM GMT", "2049-12-31T17:04:00.000Z"),
        ("50/1/2 GMT", "1950-01-02T00:00:00.000Z"),
        ("1/2/12345 GMT", "+012345-01-02T00:00:00.000Z"),
        ("0094-11-06T00:00:00Z", "0094-11-06T00:00:00.000Z"),
        ("0012-05-06 10:00 GMT", "2006-12-05T10:00:00.000Z"),
        ("0050-05-06 10:00 GMT", "1950-05-06T10:00:00.000Z"),
        ("0012-05 10:00 GMT", "2001-12-05T10:00:00.000Z"),
        ("2024-01-05 10:00 GMT", "2024-01-05T10:00:00.000Z"),
    ] {
        let output = run_with_stdin(lingua().args(["utility", "timestamp"]), input.as_bytes());
        let stdout = text(&output.stdout);
        assert!(
            stdout.starts_with(&format!("ISO 8601: {expected}\n")),
            "{input}: {stdout}{}",
            text(&output.stderr)
        );
    }
    for input in [
        "0024-01-05 10:00 GMT",
        "2024-1-5T10:00Z",
        "1/2/584556019 GMT",
        "Jan 2 584556019 GMT",
        "1/2/275761 GMT",
    ] {
        let mut command = lingua();
        command.args(["utility", "timestamp", "--json"]);
        let output = run_with_stdin(&mut command, input.as_bytes());
        assert_eq!(output.status.code(), Some(2), "{input}");
        assert!(
            text(&output.stdout).contains("\"invalid-input\""),
            "{input}: {}",
            text(&output.stdout)
        );
    }
}

fn validate_capsule_with(stdout_json: &str, extra: &str) -> Output {
    let capsule = include_str!("../../app-cases/capsule-validate-valid-json.in/valid.json");
    let edited = capsule.replacen(
        r#""stdout":"3\n""#,
        &format!(r#""stdout":{stdout_json}{extra}"#),
        1,
    );
    assert_ne!(edited, capsule, "capsule template changed");
    let dir = TempDir::new();
    let file = dir.write("capsule.json", edited);
    lingua()
        .args(["capsule", "validate"])
        .arg(&file)
        .output()
        .expect("validate capsule")
}

#[test]
fn capsule_json_is_accepted_or_refused_with_a_reason() {
    // Node keeps an unpaired surrogate. Rust strings cannot, and replacing it could
    // make a replay match by accident, so the file is refused.
    let surrogate = validate_capsule_with(r#""cut \ud83d""#, "");
    assert_eq!(surrogate.status.code(), Some(1));
    let stderr = text(&surrogate.stderr);
    assert!(stderr.contains("unpaired surrogate"), "{stderr}");
    let pair = validate_capsule_with(r#""\ud83d\ude00""#, "");
    assert_eq!(pair.status.code(), Some(0), "{}", text(&pair.stderr));

    let nested = format!(r#","extra":{}{}"#, "[".repeat(300), "]".repeat(300));
    let deep = validate_capsule_with(r#""""#, &nested);
    assert_eq!(deep.status.code(), Some(0), "{}", text(&deep.stderr));

    let nested = format!(r#","extra":{}{}"#, "[".repeat(50_000), "]".repeat(50_000));
    let too_deep = validate_capsule_with(r#""""#, &nested);
    assert_eq!(
        too_deep.status.code(),
        Some(1),
        "{}",
        text(&too_deep.stderr)
    );
}

#[cfg(unix)]
mod unix {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::process::Child;
    use std::time::{Duration, Instant};

    fn write_executable(path: &Path, script: &str) {
        std::fs::write(path, script).expect("write script");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }

    fn wait_within(child: &mut Child, limit: Duration) -> Option<std::process::ExitStatus> {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if let Some(status) = child.try_wait().expect("poll lingua") {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        None
    }

    #[test]
    fn closing_the_output_pipe_stops_the_program() {
        let dir = TempDir::new();
        let file = dir.write("ticker.js", "setInterval(() => console.log('tick'), 50);");
        let mut child = lingua()
            .args(["run", "--timeout", "20000"])
            .arg(&file)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn lingua run");
        let mut line = String::new();
        let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
        reader.read_line(&mut line).expect("first line");
        drop(reader);
        let status = wait_within(&mut child, Duration::from_secs(8)).expect("still running");
        assert_eq!((line.as_str(), status.code()), ("tick\n", Some(0)));
    }

    #[test]
    fn live_output_does_not_wait_for_a_newline() {
        let dir = TempDir::new();
        let file = dir.write(
            "progress.js",
            "process.stdout.write('Loading'); setTimeout(() => {}, 15000);",
        );
        let mut child = lingua()
            .args(["run", "--timeout", "20000"])
            .arg(&file)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn lingua run");
        let mut stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut first = [0u8; 7];
            let _ = stdout.read_exact(&mut first);
            let _ = tx.send(first);
        });
        let first = rx.recv_timeout(Duration::from_secs(8));
        // Dropping the reader closes the pipe; SIGTERM lets lingua stop its child.
        let _ = Command::new("kill").arg(child.id().to_string()).status();
        let _ = wait_within(&mut child, Duration::from_secs(8));
        assert_eq!(first.as_ref().map(|b| &b[..]), Ok(&b"Loading"[..]));
    }

    #[test]
    fn descendant_holding_stdin_does_not_delay_the_result() {
        let dir = TempDir::new();
        let file = dir.write(
            "daemon.js",
            "require('node:child_process').spawn('sleep', ['15'], { detached: true, stdio: ['inherit', 'ignore', 'ignore'] }).unref(); process.exit(0);",
        );
        let input = dir.write("input.txt", vec![b'x'; 900 * 1024]);
        let started = Instant::now();
        let output = lingua()
            .args(["run", "--json", "--timeout", "20000"])
            .arg(&file)
            .stdin(std::fs::File::open(input).expect("open input"))
            .output()
            .expect("run lingua");
        assert_eq!(output.status.code(), Some(0), "{}", text(&output.stdout));
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    #[test]
    fn version_probe_ignores_a_daemon_that_keeps_stdout_open() {
        let dir = TempDir::new();
        write_executable(
            &dir.0.join("rustc"),
            "#!/bin/sh\nif [ \"$1\" = --version ]; then sleep 15 & echo 'rustc 1.90.0 (0 2026-01-01)'; exit 0; fi\nedition=$2\nwhile [ $# -gt 0 ]; do [ \"$1\" = -o ] && out=$2; shift; done\nprintf '#!/bin/sh\\necho edition %s\\n' \"$edition\" > \"$out\"\nchmod +x \"$out\"\n",
        );
        let source = dir.write("main.rs", "fn main() {}");
        let path =
            std::env::join_paths([dir.0.as_path(), Path::new("/usr/bin"), Path::new("/bin")])
                .expect("PATH");
        let started = Instant::now();
        let output = lingua()
            .arg("run")
            .arg(&source)
            .env("PATH", path)
            .stdin(Stdio::null())
            .output()
            .expect("run lingua");
        assert_eq!(
            text(&output.stdout),
            "edition 2024\n",
            "{}",
            text(&output.stderr)
        );
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    #[test]
    fn zsh_activation_keeps_bytes_that_are_not_utf8() {
        let home = TempDir::new();
        let zsh = home.0.join("zsh");
        write_executable(&zsh, "#!/bin/sh\n");
        let rc = home.write(".zshrc", b"# configuraci\xf3n\n");
        for _ in 0..2 {
            let output = lingua()
                .args(["completion", "install", "--yes"])
                .env_clear()
                .env("HOME", &home.0)
                .env("SHELL", &zsh)
                .env("PATH", &home.0)
                .stdin(Stdio::null())
                .output()
                .expect("install completion");
            assert_eq!(output.status.code(), Some(0), "{}", text(&output.stderr));
        }
        let updated = std::fs::read(&rc).expect("read .zshrc");
        assert!(updated.starts_with(b"# configuraci\xf3n\n"));
        assert_eq!(
            text(&updated)
                .matches("# >>> lingua completion >>>")
                .count(),
            1,
            "{}",
            text(&updated)
        );
    }
}
