//! Parses structured per-test cases from Vitest/Jest JSON, pytest JUnit XML,
//! `go test -json`, and `cargo test` output, mirroring `src/main/projectTestReports.ts`.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use regex::Regex;
use serde_json::{Map, Value, json};

pub const PROJECT_TEST_MAX_CASES: usize = 5_000;
const PROJECT_TEST_VALUE_LIMIT: usize = 120;
const MESSAGE_LIMIT: usize = 2_000;
const GO_OUTPUT_LIMIT: usize = 64;
const GO_TEST_LIMIT: usize = PROJECT_TEST_MAX_CASES * 4;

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

fn extract_chai(message: &str) -> Option<(String, String)> {
    let re = Regex::new(
        r"(?m)expected (.+?) to (?:be|equal|eql|deeply equal|strictly equal) (.+?)(?:\s+//.*)?$",
    )
    .ok()?;
    let caps = re.captures(message)?;
    let whole = caps.get(0)?.as_str();
    if whole.contains(" to not ") {
        return None;
    }
    let expected = caps.get(2)?.as_str();
    if expected.starts_with("a ") || expected.starts_with("an ") {
        return None;
    }
    Some((caps.get(1)?.as_str().to_string(), expected.to_string()))
}

fn extract_jest(message: &str) -> Option<(String, String)> {
    let exp = Regex::new(r"(?m)^\s*Expected(?: value)?:\s*(.+)$")
        .ok()?
        .captures(message)?
        .get(1)?
        .as_str()
        .to_string();
    let rec = Regex::new(r"(?m)^\s*Received(?: value)?:\s*(.+)$")
        .ok()?
        .captures(message)?
        .get(1)?
        .as_str()
        .to_string();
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
    let re = Regex::new(r"(?m)^(?:\w*Error:\s*)?assert (.+?) == (.+)$").ok()?;
    let caps = re.captures(message)?;
    let left = caps.get(1)?.as_str();
    let right = caps.get(2)?.as_str();
    if !balanced_quotes(left) || !balanced_quotes(right) {
        return None;
    }
    Some((left.to_string(), right.to_string()))
}

fn extract_testify(message: &str) -> Option<(String, String)> {
    let re = Regex::new(r"expected\s*:\s*(.+)\r?\n\s*actual\s*:\s*(.+)").ok()?;
    let caps = re.captures(message)?;
    Some((
        caps.get(2)?.as_str().to_string(),
        caps.get(1)?.as_str().to_string(),
    ))
}

fn extract_go_text(message: &str) -> Option<(String, String)> {
    let expected_first = Regex::new(r"(?m)expected (.+?),? but got (.+)$").ok()?;
    if let Some(caps) = expected_first.captures(message) {
        return Some((
            caps.get(2)?.as_str().to_string(),
            caps.get(1)?.as_str().to_string(),
        ));
    }
    let got_first = Regex::new(r"(?m)\bgot:? (.+?),? want:? (.+)$").ok()?;
    let caps = got_first.captures(message)?;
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
    let left = Regex::new(r"(?m)^\s*left:\s*(.+)$")
        .ok()?
        .captures(message)?
        .get(1)?
        .as_str();
    let right = Regex::new(r"(?m)^\s*right:\s*(.+)$")
        .ok()?
        .captures(message)?
        .get(1)?
        .as_str();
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

fn relative_to_root(root_path: &Path, absolute: &str) -> Option<String> {
    let root_norm = crate::fs_permissions::normalize_lexical_path(root_path);
    let abs_norm = crate::fs_permissions::normalize_lexical_path(Path::new(absolute));
    let rel = abs_norm.strip_prefix(&root_norm).ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() || rel_str.starts_with("..") {
        return None;
    }
    Some(rel_str)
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
    let stack_sep_re = Regex::new(r"\n\s+at ").expect("stack sep regex");
    let mut list = CaseList::new();

    for suite in suites {
        let absolute = suite.get("name").and_then(Value::as_str).unwrap_or("");
        let Some(file) = relative_to_root(root_path, absolute) else {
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
                let head = stack_sep_re.split(raw).next().unwrap_or(raw);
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
    let re = Regex::new(r"&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);").expect("xml entity regex");
    re.replace_all(text, |caps: &regex::Captures<'_>| {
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

/// pytest's JUnit XML with `junit_family=xunit1`, which records each test's file.
pub fn parse_pytest_junit(xml: &str) -> Option<ParsedProjectTestCases> {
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

        let failures = xml_elements(&tc.body, "failure");
        let errors = xml_elements(&tc.body, "error");
        let failure = failures.first().or_else(|| errors.first());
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
            .map(|n| n + 1);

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
        if let Some(fail) = failure {
            let body = decode_xml(&fail.body);
            let line_re = Regex::new(&format!(r"(?m)^{}:(\d+):", regex::escape(&file))).ok();
            let fail_line = line_re
                .and_then(|re| re.captures_iter(&body).last())
                .and_then(|caps| caps.get(1)?.as_str().parse::<u64>().ok());
            let msg = fail
                .attributes
                .get("message")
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
    overflow: bool,
    frame_re: Regex,
    pkg_summary_re: Regex,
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
            overflow: false,
            frame_re: Regex::new(r"^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP):)")
                .expect("go frame regex"),
            pkg_summary_re: Regex::new(r"^(ok|FAIL|PASS|\?)\s").expect("go pkg summary regex"),
        }
    }

    pub fn push(&mut self, chunk: &str) -> String {
        self.pending.push_str(chunk);
        let mut out = String::new();
        while let Some(pos) = self.pending.find('\n') {
            let line = self.pending[..pos].trim_end_matches('\r').to_string();
            self.pending.drain(..=pos);
            out.push_str(&self.handle_line(&line));
        }
        out
    }

    pub fn flush(&mut self) -> String {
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
                        && !self.pkg_summary_re.is_match(output));
            if keep_pkg_output {
                self.remember_pkg(&dir, output);
            }
            if action == "fail" || action == "build-fail" {
                self.failed_packages.insert(dir);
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
                && !self.frame_re.is_match(output)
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

    pub fn finish(self) -> ParsedProjectTestCases {
        let mut list = CaseList::new();
        let mut parents = HashSet::new();
        for key in self.tests.keys() {
            let mut search_from = 0;
            while let Some(rel) = key[search_from..].find('/') {
                let at = search_from + rel;
                parents.insert(key[..at].to_string());
                search_from = at + 1;
            }
        }
        let go_line_re = Regex::new(r"^\s+([\w.-]+\.go):(\d+):").expect("go line regex");
        let pkg_line_re = Regex::new(r"^([\w./-]+\.go):(\d+):").expect("go pkg line regex");

        let mut test_failed_dirs = HashSet::new();
        for key in &self.order {
            let Some(state) = self.tests.get(key) else {
                continue;
            };
            let Some(status) = state.status else {
                continue;
            };
            if parents.contains(key) {
                continue;
            }
            let mut fail_file = None;
            let mut fail_line = None;
            for line in &state.output {
                if let Some(caps) = go_line_re.captures(line) {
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

        let mut failed_dirs: Vec<String> = self.failed_packages.into_iter().collect();
        failed_dirs.sort();
        for dir in failed_dirs {
            if test_failed_dirs.contains(&dir) {
                continue;
            }
            let lines = self
                .package_output
                .get(&dir)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut fail_file = None;
            let mut fail_line = None;
            for line in lines {
                if let Some(caps) = pkg_line_re.captures(line.trim()) {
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
pub fn parse_cargo_test_output(text: &str) -> ParsedProjectTestCases {
    let running_re = Regex::new(r"^\s*Running (?:unittests )?(\S+) \(").expect("cargo running re");
    let doctest_re = Regex::new(r"^\s*Doc-tests \S+").expect("cargo doctest re");
    let header_re = Regex::new(r"^---- (.+) stdout ----$").expect("cargo header re");
    let panic_re = Regex::new(r"panicked at ([^:]+):(\d+):\d+:?$").expect("cargo panic re");
    let result_re =
        Regex::new(r"^test (.+?) \.\.\. (ok|FAILED|ignored)\b").expect("cargo result re");

    struct CargoFailure {
        file: Option<String>,
        line: Option<u64>,
        message: Vec<String>,
    }

    let mut list = CaseList::new();
    let mut failures: HashMap<String, CargoFailure> = HashMap::new();
    let mut index_by_key: HashMap<String, usize> = HashMap::new();
    let mut file: Option<String> = None;
    let mut doc = false;
    let mut section: Option<String> = None;

    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(caps) = running_re.captures(line) {
            file = Some(caps[1].replace('\\', "/"));
            doc = false;
            section = None;
            continue;
        }
        if doctest_re.is_match(line) {
            file = None;
            doc = true;
            section = None;
            continue;
        }
        if let Some(caps) = header_re.captures(line) {
            let prefix = if doc {
                "doc"
            } else {
                file.as_deref().unwrap_or("")
            };
            let key = format!("{prefix}\0{}", &caps[1]);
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
                    if let Some(caps) = panic_re.captures(line) {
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
        if let Some(caps) = result_re.captures(line)
            && (file.is_some() || doc)
        {
            let name = &caps[1];
            let status = match &caps[2] {
                "ok" => TestCaseStatus::Passed,
                "FAILED" => TestCaseStatus::Failed,
                _ => TestCaseStatus::Skipped,
            };
            let entry = if doc {
                let mut parts = name.splitn(2, " - ");
                let doc_file = parts.next().unwrap_or(name).replace('\\', "/");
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
            let prefix = if doc {
                "doc"
            } else {
                file.as_deref().unwrap_or("")
            };
            let key = format!("{prefix}\0{name}");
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
            apply_failure_fields(
                entry,
                AssertionFamily::Cargo,
                fail.file,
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
        let parsed = contained_cases(parse_cargo_test_output(output));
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
        let parsed = contained_cases(parse_pytest_junit(xml).expect("junit"));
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
}
