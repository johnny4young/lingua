use std::fs;
use std::path::Path;

fn main() {
    let pkg_path = Path::new("../../package.json");
    println!("cargo:rerun-if-changed={}", pkg_path.display());
    let version = fs::read_to_string(pkg_path)
        .ok()
        .and_then(|text| extract_version(&text).map(str::to_string))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    println!("cargo:rustc-env=LINGUA_CLI_VERSION={version}");

    let nvmrc_path = Path::new("../../.nvmrc");
    println!("cargo:rerun-if-changed={}", nvmrc_path.display());
    let node_major = fs::read_to_string(nvmrc_path)
        .ok()
        .and_then(|s| {
            s.trim()
                .trim_start_matches('v')
                .split('.')
                .next()
                .map(str::to_string)
        })
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or_else(|| "26".to_string());
    println!("cargo:rustc-env=LINGUA_DEFAULT_NODE_MAJOR={node_major}");
}

fn extract_version(json_text: &str) -> Option<&str> {
    for line in json_text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("\"version\"") {
            let after_colon = rest.trim_start().strip_prefix(':')?.trim_start();
            let quoted = after_colon.strip_prefix('"')?;
            let end = quoted.find('"')?;
            return Some(&quoted[..end]);
        }
    }
    None
}
