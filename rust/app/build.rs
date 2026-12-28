use std::fs;
use std::path::Path;

fn main() {
    let pkg_path = Path::new("../../package.json");
    println!("cargo:rerun-if-changed={}", pkg_path.display());
    let text = fs::read_to_string(pkg_path).expect("read repo package.json for CLI version");
    let version = extract_version(&text).expect("find top-level version in package.json");
    println!("cargo:rustc-env=LINGUA_CLI_VERSION={version}");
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
