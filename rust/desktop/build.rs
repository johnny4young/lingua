use std::fs;
use std::path::Path;

fn main() {
    let pkg_path = Path::new("../../package.json");
    println!("cargo:rerun-if-changed={}", pkg_path.display());
    println!("cargo:rerun-if-env-changed=LINGUA_BUILD_DATE");
    println!("cargo:rerun-if-env-changed=LINGUA_WEBSITE_URL");
    println!("cargo:rerun-if-env-changed=LINGUA_LICENSE_PUBLIC_KEY_JWK");
    println!("cargo:rerun-if-env-changed=LINGUA_LICENSE_SERVER_URL");

    let pkg_text = fs::read_to_string(pkg_path).ok();

    let version = pkg_text
        .as_deref()
        .and_then(|text| extract_json_string(text, "version"))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let product_name = pkg_text
        .as_deref()
        .and_then(|text| extract_json_string(text, "productName"))
        .unwrap_or_else(|| "Lingua".to_string());
    let license = pkg_text
        .as_deref()
        .and_then(|text| extract_json_string(text, "license"))
        .unwrap_or_else(|| "FSL-1.1-MIT".to_string());
    let repository_url = pkg_text
        .as_deref()
        .and_then(|text| extract_json_string(text, "url"))
        .filter(|value| value.starts_with("https://") || value.starts_with("http://"))
        .unwrap_or_else(|| "https://github.com/johnny4young/lingua".to_string());

    println!("cargo:rustc-env=LINGUA_DESKTOP_VERSION={version}");
    println!("cargo:rustc-env=LINGUA_DESKTOP_PRODUCT_NAME={product_name}");
    println!("cargo:rustc-env=LINGUA_DESKTOP_LICENSE={license}");
    println!("cargo:rustc-env=LINGUA_DESKTOP_REPOSITORY_URL={repository_url}");

    let build_date = std::env::var("LINGUA_BUILD_DATE").unwrap_or_default();
    println!("cargo:rustc-env=LINGUA_DESKTOP_BUILD_DATE={build_date}");

    let website_url = std::env::var("LINGUA_WEBSITE_URL").unwrap_or_default();
    println!("cargo:rustc-env=LINGUA_DESKTOP_WEBSITE_URL={website_url}");

    let license_jwk = std::env::var("LINGUA_LICENSE_PUBLIC_KEY_JWK").unwrap_or_default();
    println!("cargo:rustc-env=LINGUA_DESKTOP_LICENSE_PUBLIC_KEY_JWK={license_jwk}");

    let license_server = std::env::var("LINGUA_LICENSE_SERVER_URL").unwrap_or_default();
    println!("cargo:rustc-env=LINGUA_DESKTOP_LICENSE_SERVER_URL={license_server}");
}

fn extract_json_string(json_text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    for line in json_text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(&needle) {
            let after_colon = rest.trim_start().strip_prefix(':')?.trim_start();
            let quoted = after_colon.strip_prefix('"')?;
            let end = quoted.find('"')?;
            return Some(quoted[..end].to_string());
        }
    }
    None
}
