use std::collections::HashMap;
use std::fs;
use std::path::Path;

fn main() {
    embed_windows_manifest();

    let repo_root = Path::new("../..");
    let pkg_path = repo_root.join("package.json");
    println!("cargo:rerun-if-changed={}", pkg_path.display());

    // Mirror `build/resolveEnv.mts` 4-source cascade: process env (`NAME` / `VITE_NAME`)
    // then repo-root `.env` / `.env.production` (+ `.local` overrides).
    let env_files = [
        ".env",
        ".env.local",
        ".env.production",
        ".env.production.local",
    ];
    let mut file_env = HashMap::new();
    for name in env_files {
        let path = repo_root.join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        if let Ok(text) = fs::read_to_string(&path) {
            parse_dotenv_into(&text, &mut file_env);
        }
    }

    for var in [
        "LINGUA_BUILD_DATE",
        "LINGUA_WEBSITE_URL",
        "LINGUA_LICENSE_PUBLIC_KEY_JWK",
        "LINGUA_LICENSE_SERVER_URL",
    ] {
        println!("cargo:rerun-if-env-changed={var}");
        println!("cargo:rerun-if-env-changed=VITE_{var}");
    }

    let pkg_text = fs::read_to_string(&pkg_path).ok();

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

    emit_env("LINGUA_DESKTOP_VERSION", &version);
    emit_env("LINGUA_DESKTOP_PRODUCT_NAME", &product_name);
    emit_env("LINGUA_DESKTOP_LICENSE", &license);
    emit_env("LINGUA_DESKTOP_REPOSITORY_URL", &repository_url);

    let build_date = resolve_build_time_env_var(&file_env, "LINGUA_BUILD_DATE");
    emit_env("LINGUA_DESKTOP_BUILD_DATE", &build_date);

    let website_url = resolve_build_time_env_var(&file_env, "LINGUA_WEBSITE_URL");
    emit_env("LINGUA_DESKTOP_WEBSITE_URL", &website_url);

    let license_jwk = compact_single_line(&resolve_build_time_env_var(
        &file_env,
        "LINGUA_LICENSE_PUBLIC_KEY_JWK",
    ));
    emit_env("LINGUA_DESKTOP_LICENSE_PUBLIC_KEY_JWK", &license_jwk);

    let license_server = resolve_build_time_env_var(&file_env, "LINGUA_LICENSE_SERVER_URL");
    emit_env("LINGUA_DESKTOP_LICENSE_SERVER_URL", &license_server);
}

/// rfd's custom buttons import `TaskDialogIndirect`, which only comctl32 version 6 has. Without
/// this manifest Windows loads version 5 and no binary starts, test binaries included.
fn embed_windows_manifest() {
    println!("cargo:rerun-if-changed=windows.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        println!("cargo:warning=windows.manifest is embedded only by the MSVC linker");
        return;
    }
    let folder = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let manifest = Path::new(&folder).join("windows.manifest");
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
}

fn resolve_build_time_env_var(file_env: &HashMap<String, String>, name: &str) -> String {
    let vite_name = format!("VITE_{name}");
    for val in [
        std::env::var(name).ok(),
        std::env::var(&vite_name).ok(),
        file_env.get(name).cloned(),
        file_env.get(&vite_name).cloned(),
    ]
    .into_iter()
    .flatten()
    {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    String::new()
}

fn emit_env(key: &str, value: &str) {
    let sanitized = value.replace(['\r', '\n'], "");
    println!("cargo:rustc-env={key}={sanitized}");
}

fn compact_single_line(raw: &str) -> String {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("")
}

fn parse_dotenv_into(text: &str, out: &mut HashMap<String, String>) {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some((key, raw_val)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let val = raw_val.trim();
        let unquoted = if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val[1..val.len() - 1].to_string()
        } else {
            val.split(" #").next().unwrap_or(val).trim().to_string()
        };
        out.insert(key.to_string(), unquoted);
    }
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
