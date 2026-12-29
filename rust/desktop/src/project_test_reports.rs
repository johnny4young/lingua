//! Parses structured per-test cases from Vitest/Jest JSON, pytest JUnit XML,
//! `go test -json`, and `cargo test` output, mirroring `src/main/projectTestReports.ts`.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::cargo_workspace::CargoWorkspace;

pub const PROJECT_TEST_MAX_CASES: usize = 5_000;
const PROJECT_TEST_VALUE_LIMIT: usize = 120;
const MESSAGE_LIMIT: usize = 2_000;
const GO_OUTPUT_LIMIT: usize = 64;
const GO_TEST_LIMIT: usize = PROJECT_TEST_MAX_CASES * 4;
const GO_JSON_OUTPUT_LIMIT_BYTES: usize = 16 * 1024 * 1024;
const GO_PENDING_LINE_LIMIT_BYTES: usize = 1024 * 1024;
const GO_PACKAGE_LIMIT: usize = 4_096;

static CHAI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)expected (.+?) to (?:be|equal|eql|deeply equal|strictly equal) (.+?)(?:\s+//.*)?$",
    )
    .expect("chai regex")
});
// Quoted strings match first, so a +0 inside one stays as printed.
static CHAI_ZERO_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r#"'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|(?<![\w.])\+0(?![\w.])"#)
        .expect("chai zero regex")
});
static JEST_EXP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Expected(?: value)?:\s*(.+)$").expect("jest exp regex"));
static JEST_REC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*Received(?: value)?:\s*(.+)$").expect("jest rec regex"));
static PYTEST_ASSERT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:\w*Error:\s*)?assert (.+?) == (.+)$").expect("pytest re")
});
static TESTIFY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"expected\s*:\s*(.+)\r?\n\s*actual\s*:\s*(.+)").expect("testify regex")
});
static GO_EXPECTED_FIRST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)expected (.+?),? but got (.+)$").expect("go exp regex"));
static GO_GOT_FIRST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)\bgot:? (.+?),? want:? (.+)$").expect("go got regex"));
static CARGO_LEFT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*left:\s*(.+)$").expect("cargo left regex"));
static CARGO_RIGHT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*right:\s*(.+)$").expect("cargo right regex"));
static STACK_SEP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\s+at ").expect("stack sep regex"));
static XML_ENTITY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);").expect("xml entity regex"));
static GO_FRAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP):)").expect("go frame regex")
});
static GO_PKG_SUMMARY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(ok|FAIL|PASS|\?)\s").expect("go pkg summary regex"));
static GO_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s+([\w.-]+\.go):(\d+):").expect("go line regex"));
static GO_PKG_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([\w./-]+\.go):(\d+):").expect("go pkg line regex"));
static CARGO_RUNNING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*Running (?:unittests )?(\S+) \((.*)\)$").expect("cargo running re")
});
static CARGO_DOCTEST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*Doc-tests \S+").expect("cargo doctest re"));
static CARGO_HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^---- (.+) stdout ----$").expect("cargo header re"));
static CARGO_PANIC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"panicked at ([^:]+):(\d+):\d+:?$").expect("cargo panic re"));
static CARGO_RESULT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^test (.+?) \.\.\. (ok|FAILED|ignored)\b").expect("cargo result re")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TestCaseStatus {
    Passed,
    Failed,
    Skipped,
}

impl TestCaseStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum AssertionFamily {
    Jest,
    Pytest,
    Go,
    Cargo,
}

#[derive(Debug, Clone)]
pub struct ProjectTestCase {
    pub file: String,
    pub path: Vec<String>,
    pub status: TestCaseStatus,
    pub duration_ms: Option<u64>,
    pub declaration_line: Option<u64>,
    pub failure_file: Option<String>,
    pub failure_line: Option<u64>,
    pub failure_message: Option<String>,
    pub expected: Option<String>,
    pub received: Option<String>,
    pub runnable: Option<bool>,
}

impl ProjectTestCase {
    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("file".to_string(), json!(self.file));
        obj.insert("path".to_string(), json!(self.path));
        obj.insert("status".to_string(), json!(self.status.as_str()));
        if let Some(d) = self.duration_ms {
            obj.insert("durationMs".to_string(), json!(d));
        }
        if let Some(line) = self.declaration_line {
            obj.insert("declarationLine".to_string(), json!(line));
        }
        if let Some(ref f) = self.failure_file {
            obj.insert("failureFile".to_string(), json!(f));
        }
        if let Some(line) = self.failure_line {
            obj.insert("failureLine".to_string(), json!(line));
        }
        if let Some(ref msg) = self.failure_message {
            obj.insert("failureMessage".to_string(), json!(msg));
        }
        if let Some(ref expected) = self.expected {
            obj.insert("expected".to_string(), json!(expected));
        }
        if let Some(ref received) = self.received {
            obj.insert("received".to_string(), json!(received));
        }
        if let Some(runnable) = self.runnable {
            obj.insert("runnable".to_string(), json!(runnable));
        }
        Value::Object(obj)
    }
}

#[derive(Debug, Clone)]
pub struct ParsedProjectTestCases {
    pub cases: Vec<ProjectTestCase>,
    pub truncated: bool,
}

struct CaseList {
    cases: Vec<ProjectTestCase>,
    truncated: bool,
}

impl CaseList {
    fn new() -> Self {
        Self {
            cases: Vec::new(),
            truncated: false,
        }
    }

    fn push(&mut self, entry: ProjectTestCase) {
        if self.cases.len() >= PROJECT_TEST_MAX_CASES {
            self.truncated = true;
            return;
        }
        self.cases.push(entry);
    }

    fn done(self) -> ParsedProjectTestCases {
        ParsedProjectTestCases {
            cases: self.cases,
            truncated: self.truncated,
        }
    }
}

pub fn is_project_test_relative_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 512
        || value.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7f)
    {
        return false;
    }
    if value == "." {
        return true;
    }
    if value.starts_with('/') || value.contains('\\') {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    value
        .split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != ".." && !seg.starts_with(['-', '@']))
}

/// Reports come from project code: keep only paths that stay inside the project root.
pub fn contained_cases(parsed: ParsedProjectTestCases) -> ParsedProjectTestCases {
    let cases = parsed
        .cases
        .into_iter()
        .filter(|entry| is_project_test_relative_path(&entry.file))
        .map(|mut entry| {
            if let Some(ref f) = entry.failure_file
                && !is_project_test_relative_path(f)
            {
                entry.failure_file = None;
                entry.failure_line = None;
            }
            entry
        })
        .collect();
    ParsedProjectTestCases {
        cases,
        truncated: parsed.truncated,
    }
}

fn clip_chars(text: &str, max_chars: usize) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= max_chars {
        return Some(trimmed.to_string());
    }
    Some(trimmed.chars().take(max_chars).collect())
}

fn truncate_value(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= PROJECT_TEST_VALUE_LIMIT {
        return Some(trimmed.to_string());
    }
    let prefix: String = trimmed
        .chars()
        .take(PROJECT_TEST_VALUE_LIMIT.saturating_sub(1))
        .collect();
    Some(format!("{prefix}\u{2026}"))
}

fn extract_assertion_values(
    family: AssertionFamily,
    message: Option<&str>,
) -> (Option<String>, Option<String>) {
    let Some(msg) = message else {
        return (None, None);
    };
    let pair: Option<(String, String)> = match family {
        AssertionFamily::Jest => extract_chai(msg).or_else(|| extract_jest(msg)),
        AssertionFamily::Pytest => extract_pytest(msg),
        AssertionFamily::Go => extract_testify(msg).or_else(|| extract_go_text(msg)),
        AssertionFamily::Cargo => extract_cargo(msg),
    };
    let Some((received, expected)) = pair else {
        return (None, None);
    };
    match (truncate_value(&received), truncate_value(&expected)) {
        (Some(r), Some(e)) => (Some(e), Some(r)),
        _ => (None, None),
    }
}

/// Chai prints positive zero as `+0` so it differs from `-0`.
fn plain_zero(value: &str) -> String {
    CHAI_ZERO_RE
        .try_replacen(value, 0, |caps: &fancy_regex::Captures<'_, str>| {
            let text = caps.get(0).map_or("", |m| m.as_str());
            if text == "+0" { "0" } else { text }.to_string()
        })
        .map_or_else(|_| value.to_string(), |text| text.into_owned())
}

fn extract_chai(message: &str) -> Option<(String, String)> {
    let caps = CHAI_RE.captures(message)?;
    let whole = caps.get(0)?.as_str();
    if whole.contains(" to not ") {
        return None;
    }
    let expected = caps.get(2)?.as_str();
    if expected.starts_with("a ") || expected.starts_with("an ") {
        return None;
    }
    Some((plain_zero(caps.get(1)?.as_str()), plain_zero(expected)))
}

fn extract_jest(message: &str) -> Option<(String, String)> {
    let exp = JEST_EXP_RE.captures(message)?.get(1)?.as_str().to_string();
    let rec = JEST_REC_RE.captures(message)?.get(1)?.as_str().to_string();
    Some((rec, exp))
}

fn balanced_quotes(value: &str) -> bool {
    value
        .chars()
        .filter(|&c| c == '\'')
        .count()
        .is_multiple_of(2)
        && value
            .chars()
            .filter(|&c| c == '"')
            .count()
            .is_multiple_of(2)
}

fn extract_pytest(message: &str) -> Option<(String, String)> {
    let caps = PYTEST_ASSERT_RE.captures(message)?;
    let left = caps.get(1)?.as_str();
    let right = caps.get(2)?.as_str();
    if !balanced_quotes(left) || !balanced_quotes(right) {
        return None;
    }
    Some((left.to_string(), right.to_string()))
}

fn extract_testify(message: &str) -> Option<(String, String)> {
    let caps = TESTIFY_RE.captures(message)?;
    Some((
        caps.get(2)?.as_str().to_string(),
        caps.get(1)?.as_str().to_string(),
    ))
}

fn extract_go_text(message: &str) -> Option<(String, String)> {
    if let Some(caps) = GO_EXPECTED_FIRST_RE.captures(message) {
        return Some((
            caps.get(2)?.as_str().to_string(),
            caps.get(1)?.as_str().to_string(),
        ));
    }
    let caps = GO_GOT_FIRST_RE.captures(message)?;
    Some((
        caps.get(1)?.as_str().to_string(),
        caps.get(2)?.as_str().to_string(),
    ))
}

fn strip_rust_backticks(value: &str) -> &str {
    let trimmed = value.trim();
    let no_comma = trimmed.strip_suffix(',').unwrap_or(trimmed);
    no_comma
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix('`'))
        .unwrap_or(trimmed)
}

fn extract_cargo(message: &str) -> Option<(String, String)> {
    if message.contains("left != right") {
        return None;
    }
    let left = CARGO_LEFT_RE.captures(message)?.get(1)?.as_str();
    let right = CARGO_RIGHT_RE.captures(message)?.get(1)?.as_str();
    Some((
        strip_rust_backticks(left).to_string(),
        strip_rust_backticks(right).to_string(),
    ))
}

fn apply_failure_fields(
    entry: &mut ProjectTestCase,
    family: AssertionFamily,
    file: Option<String>,
    line: Option<u64>,
    text: &str,
) {
    if let (Some(f), Some(l)) = (file, line) {
        entry.failure_file = Some(f);
        entry.failure_line = Some(l);
    }
    let msg = clip_chars(text, MESSAGE_LIMIT);
    let (expected, received) = extract_assertion_values(family, msg.as_deref());
    entry.failure_message = msg;
    entry.expected = expected;
    entry.received = received;
}

fn normalize_slash_segments(raw: &str) -> Option<(String, Vec<String>)> {
    let unified = raw.replace('\\', "/");
    let (prefix, rest) = if let Some(unc_rest) = unified.strip_prefix("//") {
        let mut iter = unc_rest.splitn(3, '/');
        let host = iter.next().filter(|s| !s.is_empty())?;
        let share = iter.next().filter(|s| !s.is_empty())?;
        let tail = iter.next().unwrap_or("");
        (format!("//{host}/{share}/"), tail)
    } else if unified.len() >= 2
        && unified.as_bytes()[0].is_ascii_alphabetic()
        && unified.as_bytes()[1] == b':'
    {
        let drive = &unified[..2];
        let after = unified[2..].strip_prefix('/')?;
        (format!("{drive}/"), after)
    } else {
        let after = unified.strip_prefix('/')?;
        ("/".to_string(), after)
    };
    let mut parts: Vec<String> = Vec::new();
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg.to_string());
        }
    }
    Some((prefix, parts))
}

fn relative_to_root_inner(
    root_str: &str,
    absolute: &str,
    case_insensitive: bool,
) -> Option<String> {
    let (root_prefix, root_parts) = normalize_slash_segments(root_str)?;
    let (abs_prefix, abs_parts) = normalize_slash_segments(absolute)?;
    let eq = |a: &str, b: &str| {
        if case_insensitive {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    if !eq(&root_prefix, &abs_prefix) || abs_parts.len() <= root_parts.len() {
        return None;
    }
    for (r, a) in root_parts.iter().zip(abs_parts.iter()) {
        if !eq(r, a) {
            return None;
        }
    }
    let rel = abs_parts[root_parts.len()..].join("/");
    if rel.is_empty() || rel.starts_with("..") {
        return None;
    }
    Some(rel)
}

pub(crate) fn relative_to_root(root_path: &Path, absolute: &Path) -> Option<String> {
    let root_norm = crate::fs_permissions::normalize_lexical_path(root_path);
    let abs_norm = crate::fs_permissions::normalize_lexical_path(absolute);
    relative_to_root_inner(
        &root_norm.to_string_lossy(),
        &abs_norm.to_string_lossy(),
        cfg!(target_os = "windows"),
    )
}

fn line_after(text: &str, prefix: &str) -> Option<u64> {
    let at = text.find(prefix)?;
    let rest = &text[at + prefix.len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok().filter(|&n| n > 0)
}

/// Vitest's JSON reporter writes the same shape as Jest's `--json`.
pub fn parse_jest_style_report(
    json_text: &str,
    root_path: &Path,
) -> Option<ParsedProjectTestCases> {
    let report: Value = serde_json::from_str(json_text).ok()?;
    let suites = report.get("testResults")?.as_array()?;
    let mut list = CaseList::new();

    for suite in suites {
        let absolute = suite.get("name").and_then(Value::as_str).unwrap_or("");
        let Some(file) = relative_to_root(root_path, Path::new(absolute)) else {
            continue;
        };
        let assertions = suite
            .get("assertionResults")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if assertions.is_empty() && suite.get("status").and_then(Value::as_str) == Some("failed") {
            let msg = suite.get("message").and_then(Value::as_str).unwrap_or("");
            let mut entry = ProjectTestCase {
                file,
                path: Vec::new(),
                status: TestCaseStatus::Failed,
                duration_ms: None,
                declaration_line: None,
                failure_file: None,
                failure_line: None,
                failure_message: None,
                expected: None,
                received: None,
                runnable: Some(false),
            };
            apply_failure_fields(&mut entry, AssertionFamily::Jest, None, None, msg);
            list.push(entry);
            continue;
        }
        for assertion in assertions {
            let mut path: Vec<String> = assertion
                .get("ancestorTitles")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let title = assertion
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            path.push(title);

            let status = match assertion.get("status").and_then(Value::as_str) {
                Some("passed") => TestCaseStatus::Passed,
                Some("failed") => TestCaseStatus::Failed,
                _ => TestCaseStatus::Skipped,
            };
            let duration_ms = assertion
                .get("duration")
                .and_then(Value::as_f64)
                .filter(|d| d.is_finite() && *d >= 0.0)
                .map(|d| d.round() as u64);
            let declaration_line = assertion
                .get("location")
                .and_then(|l| l.get("line"))
                .and_then(Value::as_u64)
                .filter(|&n| n > 0);

            let mut entry = ProjectTestCase {
                file: file.clone(),
                path,
                status,
                duration_ms,
                declaration_line,
                failure_file: None,
                failure_line: None,
                failure_message: None,
                expected: None,
                received: None,
                runnable: None,
            };
            if status == TestCaseStatus::Failed {
                let raw = assertion
                    .get("failureMessages")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let prefix = format!("{absolute}:");
                let fail_line = line_after(raw, &prefix);
                let head = STACK_SEP_RE.split(raw).next().unwrap_or(raw);
                apply_failure_fields(
                    &mut entry,
                    AssertionFamily::Jest,
                    Some(file.clone()),
                    fail_line,
                    head,
                );
            }
            list.push(entry);
        }
    }

    Some(list.done())
}

fn decode_xml(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    XML_ENTITY_RE
        .replace_all(text, |caps: &regex::Captures<'_>| {
            let entity = caps.get(1).map_or("", |m| m.as_str());
            if let Some(hex) = entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
            {
                return u32::from_str_radix(hex, 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| caps[0].to_string());
            }
            if let Some(dec) = entity.strip_prefix('#') {
                return dec
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| caps[0].to_string());
            }
            match entity.to_ascii_lowercase().as_str() {
                "lt" => "<".to_string(),
                "gt" => ">".to_string(),
                "amp" => "&".to_string(),
                "quot" => "\"".to_string(),
                "apos" => "'".to_string(),
                _ => caps[0].to_string(),
            }
        })
        .into_owned()
}

struct XmlElement {
    attributes: HashMap<String, String>,
    body: String,
}

fn read_xml_tag(xml: &str, start: usize) -> Option<(HashMap<String, String>, usize, bool)> {
    let mut attrs = HashMap::new();
    let bytes = xml.as_bytes();
    let mut idx = start;
    while idx < bytes.len() {
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if xml[idx..].starts_with("/>") {
            return Some((attrs, idx + 2, true));
        }
        if bytes.get(idx) == Some(&b'>') {
            return Some((attrs, idx + 1, false));
        }
        let name_start = idx;
        while idx < bytes.len()
            && (bytes[idx].is_ascii_alphanumeric()
                || matches!(bytes[idx], b'_' | b':' | b'.' | b'-'))
        {
            idx += 1;
        }
        if idx == name_start {
            return None;
        }
        let name = xml[name_start..idx].to_string();
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if bytes.get(idx) != Some(&b'=') {
            return None;
        }
        idx += 1;
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        let quote = *bytes.get(idx)?;
        if quote != b'"' && quote != b'\'' {
            return None;
        }
        idx += 1;
        let val_start = idx;
        let rel_close = xml[val_start..].find(quote as char)?;
        let raw_val = &xml[val_start..val_start + rel_close];
        attrs.insert(name, decode_xml(raw_val));
        idx = val_start + rel_close + 1;
    }
    None
}

fn xml_elements(xml: &str, tag: &str) -> Vec<XmlElement> {
    let mut found = Vec::new();
    let needle = format!("<{tag}");
    let close_needle = format!("</{tag}>");
    let mut from = 0;
    while let Some(rel) = xml[from..].find(&needle) {
        let open = from + rel;
        let after = open + needle.len();
        if let Some(ch) = xml[after..].chars().next()
            && !ch.is_ascii_whitespace()
            && ch != '/'
            && ch != '>'
        {
            from = open + 1;
            continue;
        }
        let Some((attributes, end, self_closing)) = read_xml_tag(xml, after) else {
            break;
        };
        if self_closing {
            found.push(XmlElement {
                attributes,
                body: String::new(),
            });
            from = end;
            continue;
        }
        let Some(rel_close) = xml[end..].find(&close_needle) else {
            break;
        };
        found.push(XmlElement {
            attributes,
            body: xml[end..end + rel_close].to_string(),
        });
        from = end + rel_close + close_needle.len();
    }
    found
}

/// pytest writes paths relative to its own root folder, which can sit above the project.
fn rebase_onto_project(file: String, root_path: &Path) -> String {
    if root_path.join(&file).exists() {
        return file;
    }
    file.match_indices('/')
        .map(|(at, _)| (&file[..at], &file[at + 1..]))
        .find(|(above, inside)| root_path.ends_with(above) && root_path.join(inside).exists())
        .map(|(_, inside)| inside.to_string())
        .unwrap_or(file)
}

/// pytest's JUnit XML with `junit_family=xunit1`, which records each test's file.
pub fn parse_pytest_junit(xml: &str, root_path: &Path) -> Option<ParsedProjectTestCases> {
    if !xml.contains("<testsuite") {
        return None;
    }
    let mut list = CaseList::new();
    for tc in xml_elements(xml, "testcase") {
        let Some(file) = tc
            .attributes
            .get("file")
            .map(|f| f.replace('\\', "/"))
            .filter(|f| !f.is_empty() && !f.starts_with('/') && !f.starts_with(".."))
        else {
            continue;
        };
        let Some(name) = tc.attributes.get("name").filter(|n| !n.is_empty()) else {
            continue;
        };
        let module = file.strip_suffix(".py").unwrap_or(&file).replace('/', ".");
        let classname = tc
            .attributes
            .get("classname")
            .map(String::as_str)
            .unwrap_or("");
        let mut path: Vec<String> = classname
            .strip_prefix(&format!("{module}."))
            .map(|rest| {
                rest.split('.')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        path.push(name.clone());
        let file = rebase_onto_project(file, root_path);

        let failures = xml_elements(&tc.body, "failure");
        let errors = xml_elements(&tc.body, "error");
        let failure = failures.first().or_else(|| errors.first());
        // The module could not be imported, so there is no test to name or rerun.
        let is_collection_error = failure.is_some_and(|f| {
            f.attributes.get("message").map(String::as_str) == Some("collection failure")
        });
        if is_collection_error {
            path.clear();
        }
        let skipped = !xml_elements(&tc.body, "skipped").is_empty();
        let status = if failure.is_some() {
            TestCaseStatus::Failed
        } else if skipped {
            TestCaseStatus::Skipped
        } else {
            TestCaseStatus::Passed
        };
        let duration_ms = tc
            .attributes
            .get("time")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|s| s.is_finite() && *s >= 0.0)
            .map(|s| (s * 1000.0).round() as u64);
        // pytest writes the 0-based line of the test function (or its first decorator).
        let declaration_line = tc
            .attributes
            .get("line")
            .and_then(|s| s.parse::<u64>().ok())
            .and_then(|n| n.checked_add(1));

        let mut entry = ProjectTestCase {
            file: file.clone(),
            path,
            status,
            duration_ms,
            declaration_line,
            failure_file: None,
            failure_line: None,
            failure_message: None,
            expected: None,
            received: None,
            runnable: is_collection_error.then_some(false),
        };
        if let Some(fail) = failure {
            let body = decode_xml(&fail.body);
            let line_re = Regex::new(&format!(r"(?m)^{}:(\d+):", regex::escape(&file))).ok();
            let fail_line = line_re
                .and_then(|re| re.captures_iter(&body).last())
                .and_then(|caps| caps.get(1)?.as_str().parse::<u64>().ok());
            let msg = fail
                .attributes
                .get("message")
                .filter(|_| !is_collection_error)
                .map(String::as_str)
                .unwrap_or(body.as_str());
            apply_failure_fields(
                &mut entry,
                AssertionFamily::Pytest,
                Some(file),
                fail_line,
                msg,
            );
        }
        list.push(entry);
    }
    Some(list.done())
}

struct GoTestState {
    file: String,
    path: Vec<String>,
    status: Option<TestCaseStatus>,
    duration_ms: Option<u64>,
    output: Vec<String>,
}

/// Streams `go test -json` events into human-readable output while collecting leaf test cases.
pub struct GoTestCollector {
    module_path: String,
    tests: HashMap<String, GoTestState>,
    order: Vec<String>,
    package_output: HashMap<String, Vec<String>>,
    failed_packages: HashSet<String>,
    pending: String,
    skip_until_newline: bool,
    raw_bytes: usize,
    overflow: bool,
}

impl GoTestCollector {
    pub fn new(module_path: String) -> Self {
        Self {
            module_path,
            tests: HashMap::new(),
            order: Vec::new(),
            package_output: HashMap::new(),
            failed_packages: HashSet::new(),
            pending: String::new(),
            skip_until_newline: false,
            raw_bytes: 0,
            overflow: false,
        }
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if self.raw_bytes >= GO_JSON_OUTPUT_LIMIT_BYTES {
            self.overflow = true;
            return String::new();
        }
        let room = GO_JSON_OUTPUT_LIMIT_BYTES - self.raw_bytes;
        let slice = if chunk.len() <= room {
            chunk
        } else {
            self.overflow = true;
            let mut end = room;
            while !chunk.is_char_boundary(end) {
                end -= 1;
            }
            &chunk[..end]
        };
        self.raw_bytes += slice.len();

        let mut out = String::new();
        let mut cursor = slice;
        while !cursor.is_empty() {
            if self.skip_until_newline {
                if let Some(pos) = cursor.find('\n') {
                    self.skip_until_newline = false;
                    cursor = &cursor[pos + 1..];
                } else {
                    break;
                }
            }
            if let Some(pos) = cursor.find('\n') {
                let piece = &cursor[..pos];
                cursor = &cursor[pos + 1..];
                if self.pending.len() + piece.len() > GO_PENDING_LINE_LIMIT_BYTES {
                    self.pending.clear();
                    self.overflow = true;
                    continue;
                }
                self.pending.push_str(piece);
                let line = std::mem::take(&mut self.pending);
                let trimmed = line.trim_end_matches('\r');
                out.push_str(&self.handle_line(trimmed));
            } else {
                if self.pending.len() + cursor.len() > GO_PENDING_LINE_LIMIT_BYTES {
                    self.pending.clear();
                    self.skip_until_newline = true;
                    self.overflow = true;
                } else {
                    self.pending.push_str(cursor);
                }
                break;
            }
        }
        out
    }

    pub fn flush(&mut self) -> String {
        self.skip_until_newline = false;
        let rest = std::mem::take(&mut self.pending);
        let trimmed = rest.trim_end_matches('\r');
        if trimmed.is_empty() {
            String::new()
        } else {
            self.handle_line(trimmed)
        }
    }

    fn directory_of(&self, pkg: &str) -> Option<String> {
        if pkg.is_empty() {
            return None;
        }
        if pkg == self.module_path {
            Some(".".to_string())
        } else {
            pkg.strip_prefix(&format!("{}/", self.module_path))
                .map(str::to_string)
        }
    }

    fn remember_pkg(&mut self, dir: &str, text: &str) {
        if !self.package_output.contains_key(dir) && self.package_output.len() >= GO_PACKAGE_LIMIT {
            self.overflow = true;
            return;
        }
        let lines = self.package_output.entry(dir.to_string()).or_default();
        if lines.len() < GO_OUTPUT_LIMIT {
            lines.push(text.trim_end().to_string());
        }
    }

    fn handle_line(&mut self, line: &str) -> String {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            return format!("{line}\n");
        };
        let output = event.get("Output").and_then(Value::as_str).unwrap_or("");
        let action = event.get("Action").and_then(Value::as_str).unwrap_or("");
        let import_path = event
            .get("ImportPath")
            .and_then(Value::as_str)
            .and_then(|s| s.split(' ').next())
            .map(|s| s.strip_suffix(".test").unwrap_or(s))
            .unwrap_or("");
        let pkg = event
            .get("Package")
            .and_then(Value::as_str)
            .unwrap_or(import_path);
        let Some(dir) = self.directory_of(pkg) else {
            return output.to_string();
        };
        let name = event.get("Test").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            let keep_pkg_output =
                (action == "build-output" && !output.is_empty() && !output.starts_with("# "))
                    || (action == "output"
                        && !output.is_empty()
                        && !GO_PKG_SUMMARY_RE.is_match(output));
            if keep_pkg_output {
                self.remember_pkg(&dir, output);
            }
            if action == "fail" || action == "build-fail" {
                if self.failed_packages.len() >= GO_PACKAGE_LIMIT
                    && !self.failed_packages.contains(&dir)
                {
                    self.overflow = true;
                } else {
                    self.failed_packages.insert(dir);
                }
            }
            return output.to_string();
        }
        let key = format!("{dir}\0{name}");
        if !self.tests.contains_key(&key) {
            if self.tests.len() >= GO_TEST_LIMIT {
                self.overflow = true;
                return output.to_string();
            }
            self.order.push(key.clone());
            self.tests.insert(
                key.clone(),
                GoTestState {
                    file: dir,
                    path: name.split('/').map(str::to_string).collect(),
                    status: None,
                    duration_ms: None,
                    output: Vec::new(),
                },
            );
        }
        if let Some(state) = self.tests.get_mut(&key) {
            if action == "output"
                && !output.is_empty()
                && !GO_FRAME_RE.is_match(output)
                && state.output.len() < GO_OUTPUT_LIMIT
            {
                state.output.push(output.trim_end().to_string());
            } else if matches!(action, "pass" | "fail" | "skip") {
                state.status = Some(match action {
                    "pass" => TestCaseStatus::Passed,
                    "fail" => TestCaseStatus::Failed,
                    _ => TestCaseStatus::Skipped,
                });
                if let Some(elapsed) = event.get("Elapsed").and_then(Value::as_f64)
                    && elapsed.is_finite()
                    && elapsed >= 0.0
                {
                    state.duration_ms = Some((elapsed * 1000.0).round() as u64);
                }
            }
        }
        output.to_string()
    }

    pub fn finish(&mut self) -> ParsedProjectTestCases {
        let tests = std::mem::take(&mut self.tests);
        let order = std::mem::take(&mut self.order);
        let package_output = std::mem::take(&mut self.package_output);
        let failed_packages = std::mem::take(&mut self.failed_packages);
        self.pending.clear();

        let mut list = CaseList::new();
        let mut parents = HashSet::new();
        for key in tests.keys() {
            let mut search_from = 0;
            while let Some(rel) = key[search_from..].find('/') {
                let at = search_from + rel;
                parents.insert(key[..at].to_string());
                search_from = at + 1;
            }
        }

        // A parent repeats its subtests' failures, unless it failed on its own.
        let mut failed_parents = HashSet::new();
        for (key, state) in &tests {
            if state.status == Some(TestCaseStatus::Failed) {
                failed_parents.extend(key.match_indices('/').map(|(at, _)| &key[..at]));
            }
        }

        let mut test_failed_dirs = HashSet::new();
        for key in &order {
            let Some(state) = tests.get(key) else {
                continue;
            };
            let Some(status) = state.status else {
                continue;
            };
            let failed_on_its_own =
                status == TestCaseStatus::Failed && !failed_parents.contains(key.as_str());
            if parents.contains(key) && !failed_on_its_own {
                continue;
            }
            let mut fail_file = None;
            let mut fail_line = None;
            for line in &state.output {
                if let Some(caps) = GO_LINE_RE.captures(line) {
                    let fname = caps.get(1).map_or("", |m| m.as_str());
                    fail_file = Some(if state.file == "." {
                        fname.to_string()
                    } else {
                        format!("{}/{fname}", state.file)
                    });
                    fail_line = caps.get(2).and_then(|m| m.as_str().parse::<u64>().ok());
                    break;
                }
            }
            if status == TestCaseStatus::Failed {
                test_failed_dirs.insert(state.file.clone());
            }
            let mut entry = ProjectTestCase {
                file: state.file.clone(),
                path: state.path.clone(),
                status,
                duration_ms: state.duration_ms,
                declaration_line: None,
                failure_file: None,
                failure_line: None,
                failure_message: None,
                expected: None,
                received: None,
                runnable: None,
            };
            if status == TestCaseStatus::Failed {
                apply_failure_fields(
                    &mut entry,
                    AssertionFamily::Go,
                    fail_file,
                    fail_line,
                    &state.output.join("\n"),
                );
            }
            list.push(entry);
        }

        let mut failed_dirs: Vec<String> = failed_packages.into_iter().collect();
        failed_dirs.sort();
        for dir in failed_dirs {
            if test_failed_dirs.contains(&dir) {
                continue;
            }
            let lines = package_output.get(&dir).map(Vec::as_slice).unwrap_or(&[]);
            let mut fail_file = None;
            let mut fail_line = None;
            for line in lines {
                if let Some(caps) = GO_PKG_LINE_RE.captures(line.trim()) {
                    fail_file = caps.get(1).map(|m| m.as_str().to_string());
                    fail_line = caps.get(2).and_then(|m| m.as_str().parse::<u64>().ok());
                    break;
                }
            }
            let mut entry = ProjectTestCase {
                file: dir,
                path: Vec::new(),
                status: TestCaseStatus::Failed,
                duration_ms: None,
                declaration_line: None,
                failure_file: None,
                failure_line: None,
                failure_message: None,
                expected: None,
                received: None,
                runnable: Some(false),
            };
            apply_failure_fields(
                &mut entry,
                AssertionFamily::Go,
                fail_file,
                fail_line,
                &lines.join("\n"),
            );
            list.push(entry);
        }

        if self.overflow {
            list.truncated = true;
        }
        list.done()
    }
}

/// Parses `cargo test` libtest text output into structured test cases.
pub fn parse_cargo_test_output(
    text: &str,
    workspace: Option<&CargoWorkspace>,
) -> ParsedProjectTestCases {
    struct CargoFailure {
        file: Option<String>,
        line: Option<u64>,
        message: Vec<String>,
    }

    let mut list = CaseList::new();
    let mut failures: HashMap<String, CargoFailure> = HashMap::new();
    let mut index_by_key: HashMap<String, usize> = HashMap::new();
    let mut file: Option<String> = None;
    // The whole header: every workspace member prints the same `src/lib.rs`.
    let mut suite = "";
    let mut doc = false;
    let mut section: Option<String> = None;

    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(caps) = CARGO_RUNNING_RE.captures(line) {
            let source = caps[1].replace('\\', "/");
            file = workspace
                .and_then(|workspace| workspace.suite_file(&source, &caps[2]))
                .or(Some(source));
            suite = line;
            doc = false;
            section = None;
            continue;
        }
        if CARGO_DOCTEST_RE.is_match(line) {
            file = None;
            suite = line;
            doc = true;
            section = None;
            continue;
        }
        if let Some(caps) = CARGO_HEADER_RE.captures(line) {
            let key = format!("{suite}\0{}", &caps[1]);
            failures.insert(
                key.clone(),
                CargoFailure {
                    file: None,
                    line: None,
                    message: Vec::new(),
                },
            );
            section = Some(key);
            continue;
        }
        if let Some(ref cur_section) = section {
            if line.starts_with("failures:")
                || line.starts_with("test result:")
                || line.starts_with("---- ")
            {
                section = None;
            } else {
                if let Some(fail) = failures.get_mut(cur_section) {
                    if let Some(caps) = CARGO_PANIC_RE.captures(line) {
                        fail.file = Some(caps[1].replace('\\', "/"));
                        fail.line = caps[2].parse::<u64>().ok();
                    } else if !line.trim().is_empty()
                        && !line.starts_with("note: run with")
                        && fail.message.len() < GO_OUTPUT_LIMIT
                    {
                        fail.message.push(line.to_string());
                    }
                }
                continue;
            }
        }
        if let Some(caps) = CARGO_RESULT_RE.captures(line)
            && (file.is_some() || doc)
        {
            // libtest adds the mode, as in `tests::boom - should panic`; a Rust path has no spaces.
            let name = match caps[1].split_once(" - ") {
                Some((plain, _)) if !doc => plain,
                _ => caps.get(1).map_or("", |m| m.as_str()),
            };
            let status = match &caps[2] {
                "ok" => TestCaseStatus::Passed,
                "FAILED" => TestCaseStatus::Failed,
                _ => TestCaseStatus::Skipped,
            };
            let entry = if doc {
                let mut parts = name.splitn(2, " - ");
                let doc_file = parts.next().unwrap_or(name).replace('\\', "/");
                let doc_file = workspace
                    .and_then(|workspace| workspace.location(doc_file.clone()))
                    .unwrap_or(doc_file);
                let doc_name = parts.next().filter(|s| !s.is_empty()).unwrap_or(name);
                ProjectTestCase {
                    file: doc_file,
                    path: vec![doc_name.to_string()],
                    status,
                    duration_ms: None,
                    declaration_line: None,
                    failure_file: None,
                    failure_line: None,
                    failure_message: None,
                    expected: None,
                    received: None,
                    runnable: Some(false),
                }
            } else {
                ProjectTestCase {
                    file: file.clone().unwrap_or_default(),
                    path: name.split("::").map(str::to_string).collect(),
                    status,
                    duration_ms: None,
                    declaration_line: None,
                    failure_file: None,
                    failure_line: None,
                    failure_message: None,
                    expected: None,
                    received: None,
                    runnable: None,
                }
            };
            let key = format!("{suite}\0{name}");
            let idx = list.cases.len();
            list.push(entry);
            if idx < list.cases.len() {
                index_by_key.insert(key, idx);
            }
        }
    }

    for (key, fail) in failures {
        if let Some(&idx) = index_by_key.get(&key)
            && let Some(entry) = list.cases.get_mut(idx)
        {
            let file = match workspace {
                Some(workspace) => fail.file.and_then(|file| workspace.location(file)),
                None => fail.file,
            };
            apply_failure_fields(
                entry,
                AssertionFamily::Cargo,
                file,
                fail.line,
                &fail.message.join("\n"),
            );
        }
    }

    list.done()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cargo_unit_failures_and_doctests() {
        let output = r#"
     Running unittests src/lib.rs (target/debug/deps/demo-1234)
running 3 tests
test math::adds ... ok
test math::subs ... FAILED
test math::ignored_one ... ignored

failures:

---- math::subs stdout ----
thread 'math::subs' panicked at src/lib.rs:14:5:
assertion `left == right` failed
  left: 3
 right: 4
note: run with `RUST_BACKTRACE=1`

   Doc-tests demo
test src/lib.rs - add (line 2) ... ok
"#;
        let parsed = contained_cases(parse_cargo_test_output(output, None));
        assert!(!parsed.truncated);
        assert_eq!(parsed.cases.len(), 4);
        assert_eq!(parsed.cases[0].file, "src/lib.rs");
        assert_eq!(parsed.cases[0].path, ["math", "adds"]);
        assert_eq!(parsed.cases[0].status, TestCaseStatus::Passed);

        assert_eq!(parsed.cases[1].status, TestCaseStatus::Failed);
        assert_eq!(parsed.cases[1].failure_file.as_deref(), Some("src/lib.rs"));
        assert_eq!(parsed.cases[1].failure_line, Some(14));
        assert_eq!(parsed.cases[1].received.as_deref(), Some("3"));
        assert_eq!(parsed.cases[1].expected.as_deref(), Some("4"));

        assert_eq!(parsed.cases[2].status, TestCaseStatus::Skipped);
        assert_eq!(parsed.cases[3].runnable, Some(false));
    }

    #[test]
    fn parses_go_json_leaves_and_strips_parents() {
        let mut collector = GoTestCollector::new("example.com/app".to_string());
        let events = [
            r#"{"Action":"run","Package":"example.com/app/pkg","Test":"TestMath"}"#,
            r#"{"Action":"run","Package":"example.com/app/pkg","Test":"TestMath/add"}"#,
            r#"{"Action":"pass","Package":"example.com/app/pkg","Test":"TestMath/add","Elapsed":0.01}"#,
            r#"{"Action":"run","Package":"example.com/app/pkg","Test":"TestMath/sub"}"#,
            r#"{"Action":"output","Package":"example.com/app/pkg","Test":"TestMath/sub","Output":"    math_test.go:22: got 1 want 2\n"}"#,
            r#"{"Action":"fail","Package":"example.com/app/pkg","Test":"TestMath/sub","Elapsed":0.02}"#,
            r#"{"Action":"fail","Package":"example.com/app/pkg","Test":"TestMath","Elapsed":0.03}"#,
        ]
        .join("\n")
            + "\n";
        let streamed = collector.push(&events);
        let tail = collector.flush();
        assert!(format!("{streamed}{tail}").contains("math_test.go:22"));

        let parsed = contained_cases(collector.finish());
        assert_eq!(parsed.cases.len(), 2);
        assert_eq!(parsed.cases[0].file, "pkg");
        assert_eq!(parsed.cases[0].path, ["TestMath", "add"]);
        assert_eq!(parsed.cases[0].status, TestCaseStatus::Passed);
        assert_eq!(parsed.cases[1].status, TestCaseStatus::Failed);
        assert_eq!(
            parsed.cases[1].failure_file.as_deref(),
            Some("pkg/math_test.go")
        );
        assert_eq!(parsed.cases[1].failure_line, Some(22));
        assert_eq!(parsed.cases[1].received.as_deref(), Some("1"));
        assert_eq!(parsed.cases[1].expected.as_deref(), Some("2"));
    }

    #[test]
    fn parses_pytest_junit_xml_and_assertion_values() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<testsuite name="pytest" tests="2">
  <testcase classname="tests.test_calc.TestCalc" name="test_add" file="tests/test_calc.py" line="5" time="0.004" />
  <testcase classname="tests.test_calc.TestCalc" name="test_fail" file="tests/test_calc.py" line="9" time="0.008">
    <failure message="AssertionError: assert 3 == 4">tests/test_calc.py:11: AssertionError</failure>
  </testcase>
</testsuite>"#;
        let parsed =
            contained_cases(parse_pytest_junit(xml, Path::new("/tmp/project")).expect("junit"));
        assert_eq!(parsed.cases.len(), 2);
        assert_eq!(parsed.cases[0].path, ["TestCalc", "test_add"]);
        assert_eq!(parsed.cases[0].declaration_line, Some(6));
        assert_eq!(parsed.cases[1].status, TestCaseStatus::Failed);
        assert_eq!(parsed.cases[1].failure_line, Some(11));
        assert_eq!(parsed.cases[1].received.as_deref(), Some("3"));
        assert_eq!(parsed.cases[1].expected.as_deref(), Some("4"));
    }

    #[test]
    fn parses_jest_vitest_json_and_drops_outside_paths() {
        let root = Path::new("/tmp/project");
        let report = json!({
            "testResults": [
                {
                    "name": "/tmp/project/tests/math.test.ts",
                    "status": "failed",
                    "assertionResults": [
                        {
                            "ancestorTitles": ["math"],
                            "title": "adds",
                            "status": "passed",
                            "duration": 3,
                            "location": { "line": 4 }
                        },
                        {
                            "ancestorTitles": ["math"],
                            "title": "fails",
                            "status": "failed",
                            "duration": 7,
                            "failureMessages": [
                                "AssertionError: expected 10 to be 12\n    at /tmp/project/tests/math.test.ts:9:12"
                            ]
                        }
                    ]
                },
                {
                    "name": "/etc/passwd",
                    "status": "passed",
                    "assertionResults": [
                        { "ancestorTitles": [], "title": "escape", "status": "passed" }
                    ]
                }
            ]
        })
        .to_string();
        let parsed = contained_cases(parse_jest_style_report(&report, root).expect("jest json"));
        assert_eq!(parsed.cases.len(), 2);
        assert_eq!(parsed.cases[0].file, "tests/math.test.ts");
        assert_eq!(parsed.cases[0].declaration_line, Some(4));
        assert_eq!(parsed.cases[1].failure_line, Some(9));
        assert_eq!(parsed.cases[1].received.as_deref(), Some("10"));
        assert_eq!(parsed.cases[1].expected.as_deref(), Some("12"));
    }

    #[test]
    fn reads_the_positive_zero_chai_prints_as_plain_zero() {
        let values = |message: &str| {
            let (expected, received) =
                extract_assertion_values(AssertionFamily::Jest, Some(message));
            (received.unwrap_or_default(), expected.unwrap_or_default())
        };
        let pair = |received: &str, expected: &str| (received.to_string(), expected.to_string());
        assert_eq!(
            values("AssertionError: expected -0 to be +0 // Object.is equality"),
            pair("-0", "0")
        );
        assert_eq!(
            values("AssertionError: expected [ +0, 1 ] to deeply equal [ +0, 2 ]"),
            pair("[ 0, 1 ]", "[ 0, 2 ]")
        );
        assert_eq!(
            values("AssertionError: expected 'v+0' to be +0.5"),
            pair("'v+0'", "+0.5")
        );
        assert_eq!(
            values(r"AssertionError: expected 'a +0 \' b' to be +0"),
            pair(r"'a +0 \' b'", "0")
        );
    }

    #[test]
    fn cargo_failures_stay_with_their_own_workspace_member() {
        let output = "     Running unittests src/lib.rs (target/debug/deps/a-1)\n\
             test tests::boom - should panic ... FAILED\n\
             test tests::it_works ... FAILED\n\
             ---- tests::boom stdout ----\n\
             note: test did not panic as expected at crates/a/src/lib.rs:1:95\n\
             ---- tests::it_works stdout ----\n\
             thread 'tests::it_works' panicked at crates/a/src/lib.rs:1:49:\n\
             broken in a\n\
             test result: FAILED. 0 passed; 2 failed\n     \
             Running unittests src/lib.rs (target/debug/deps/b-1)\n\
             test tests::it_works ... ok\n";
        let cases = parse_cargo_test_output(output, None).cases;
        assert_eq!(cases.len(), 3);
        assert_eq!(cases[0].path, ["tests", "boom"]);
        assert_eq!(
            cases[0].failure_message.as_deref(),
            Some("note: test did not panic as expected at crates/a/src/lib.rs:1:95")
        );
        assert_eq!(cases[1].failure_message.as_deref(), Some("broken in a"));
        assert_eq!(
            cases[1].failure_file.as_deref(),
            Some("crates/a/src/lib.rs")
        );
        assert_eq!(cases[2].status, TestCaseStatus::Passed);
        assert_eq!(cases[2].failure_message, None);
    }

    #[test]
    fn a_go_test_that_fails_outside_its_subtests_is_reported() {
        let mut collector = GoTestCollector::new("example.com/app".to_string());
        collector.push(
            &[
                r#"{"Action":"pass","Package":"example.com/app","Test":"TestMath/add"}"#,
                r#"{"Action":"output","Package":"example.com/app","Test":"TestMath","Output":"    a_test.go:3: got 1 want 2\n"}"#,
                r#"{"Action":"fail","Package":"example.com/app","Test":"TestMath"}"#,
                r#"{"Action":"fail","Package":"example.com/app"}"#,
                "",
            ]
            .join("\n"),
        );
        let cases = collector.finish().cases;
        assert_eq!(cases.len(), 2);
        assert_eq!(cases[1].path, ["TestMath"]);
        assert_eq!(cases[1].status, TestCaseStatus::Failed);
        assert_eq!(cases[1].failure_line, Some(3));
        assert_eq!(cases[1].received.as_deref(), Some("1"));
    }

    #[test]
    fn pytest_paths_and_import_errors_fit_a_project_below_the_pytest_root() {
        let uuid = crate::ipc::generate_uuid_v4();
        let base = std::env::temp_dir().join(format!("lingua-pytest-root-{uuid}"));
        let root = base.join("backend");
        std::fs::create_dir_all(root.join("tests")).unwrap();
        for name in ["test_bad.py", "test_good.py"] {
            std::fs::write(root.join("tests").join(name), "").unwrap();
        }
        let xml = r#"<testsuite>
<testcase classname="" name="backend.tests.test_bad" file="backend/tests/test_bad.py"><error message="collection failure">ImportError while importing test module.
tests/test_bad.py:1: in &lt;module&gt;
E   ModuleNotFoundError: No module named 'nope_missing'</error></testcase>
<testcase classname="backend.tests.test_good.TestApi" name="test_ok" file="backend/tests/test_good.py" />
</testsuite>"#;
        let cases = parse_pytest_junit(xml, &root).unwrap().cases;
        let _ = std::fs::remove_dir_all(&base);

        assert_eq!(cases[0].file, "tests/test_bad.py");
        assert!(cases[0].path.is_empty());
        assert_eq!(cases[0].runnable, Some(false));
        assert_eq!(cases[0].failure_line, Some(1));
        let message = cases[0].failure_message.as_deref().unwrap();
        assert!(message.contains("No module named 'nope_missing'"));

        assert_eq!(cases[1].file, "tests/test_good.py");
        assert_eq!(cases[1].path, ["TestApi", "test_ok"]);
        assert_eq!(cases[1].runnable, None);
    }

    #[test]
    fn guards_pytest_u64_max_line_and_bounds_go_pending_lines() {
        let xml = r#"<testsuite><testcase classname="a" name="test_max" file="a.py" line="18446744073709551615" /></testsuite>"#;
        let parsed = parse_pytest_junit(xml, Path::new("/tmp/project")).expect("junit");
        assert_eq!(parsed.cases.len(), 1);
        assert_eq!(parsed.cases[0].declaration_line, None);

        let mut collector = GoTestCollector::new("example.com/app".to_string());
        let huge = "x".repeat(2 * 1024 * 1024);
        let _ = collector.push(&huge);
        let parsed_go = collector.finish();
        assert!(parsed_go.truncated);

        // Windows case-insensitive drive, UNC, and directory prefixes stay matched.
        assert_eq!(
            relative_to_root_inner(r"C:\Proj", "c:/proj/tests/a.test.ts", true).as_deref(),
            Some("tests/a.test.ts")
        );
        assert_eq!(
            relative_to_root_inner(
                r"\\Server\Share\Proj",
                r"\\server\share\proj\a.test.ts",
                true
            )
            .as_deref(),
            Some("a.test.ts")
        );
        assert_eq!(
            relative_to_root_inner("/tmp/Proj", "/tmp/proj/tests/a.test.ts", false),
            None
        );
    }
}
