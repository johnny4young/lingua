//! Maps `cargo test` output and scopes to the packages of a Cargo workspace.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::fs_permissions::normalize_lexical_path;
use crate::project_test_reports::relative_to_root;
use crate::runners::run_command_bounded;

const METADATA_TIMEOUT: Duration = Duration::from_secs(10);

struct CargoTarget {
    package: String,
    package_dir: PathBuf,
    crate_name: String,
    args: Vec<String>,
    source: PathBuf,
}

pub struct CargoWorkspace {
    project_root: PathBuf,
    workspace_root: PathBuf,
    targets: Vec<CargoTarget>,
}

impl CargoWorkspace {
    /// `None` for a plain package, and when `cargo metadata` fails or takes too long.
    pub fn load(cargo: &Path, project_root: &Path, env: &HashMap<String, String>) -> Option<Self> {
        let args = ["metadata", "--no-deps", "--format-version", "1"];
        let root = Some(project_root);
        let out =
            run_command_bounded(cargo, &args, root, env, None, METADATA_TIMEOUT, None).ok()?;
        (out.exit_code == 0)
            .then(|| Self::parse(&out.stdout, project_root))
            .flatten()
    }

    fn parse(metadata: &str, project_root: &Path) -> Option<Self> {
        let metadata: Value = serde_json::from_str(metadata).ok()?;
        let workspace_root = PathBuf::from(metadata["workspace_root"].as_str()?);
        let packages = metadata["packages"].as_array()?;
        let mut targets = Vec::new();
        let mut is_plain_package = packages.len() == 1;
        for package in packages {
            let name = package["name"].as_str()?;
            let package_dir = Path::new(package["manifest_path"].as_str()?).parent()?;
            is_plain_package &= package_dir == workspace_root;
            for target in package["targets"].as_array()? {
                let target_name = target["name"].as_str()?;
                let Some(args) = target_args(&target["kind"], target_name) else {
                    continue;
                };
                targets.push(CargoTarget {
                    package: name.to_string(),
                    package_dir: package_dir.to_path_buf(),
                    crate_name: target_name.replace('-', "_"),
                    args,
                    source: PathBuf::from(target["src_path"].as_str()?),
                });
            }
        }
        (!is_plain_package).then(|| Self {
            project_root: project_root.to_path_buf(),
            workspace_root,
            targets,
        })
    }

    /// The project file behind a `Running <source> (<binary>)` header.
    pub fn suite_file(&self, source: &str, binary: &str) -> Option<String> {
        let binary = self.project_root.join(binary);
        let crate_name = binary.file_stem()?.to_str()?.rsplit_once('-')?.0;
        let crate_name = crate_name.replace('-', "_");
        let mut found: Vec<_> = self
            .targets
            .iter()
            .filter(|target| {
                target.crate_name == crate_name
                    && normalize_lexical_path(&target.package_dir.join(source))
                        == normalize_lexical_path(&target.source)
            })
            .collect();
        if found.len() > 1 {
            // Members can share a target name; the compiler lists the root file next to the binary.
            let dep_info = fs::read_to_string(binary.with_extension("d")).ok()?;
            let sources = dep_info.lines().next()?.split_once(": ")?.1;
            let sources = sources.replace("\\ ", " ").replace('\\', "/");
            found.retain(|target| {
                let in_workspace = relative_to_root(&self.workspace_root, &target.source);
                let absolute = target.source.to_string_lossy().replace('\\', "/");
                in_workspace.into_iter().chain([absolute]).any(|path| {
                    sources
                        .strip_prefix(path.as_str())
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
                })
            });
        }
        match found[..] {
            [target] => self.project_file(&target.source),
            _ => None,
        }
    }

    /// Rust reports source locations relative to the workspace root, which can sit above the
    /// project. `None` for a file outside the project.
    pub fn location(&self, path: String) -> Option<String> {
        let source = self.workspace_root.join(&path);
        if source.is_file() {
            self.project_file(&source)
        } else {
            Some(path)
        }
    }

    /// The arguments that run only the package and target of a test file.
    pub fn scope_args(&self, file: &str) -> Option<Vec<String>> {
        let mut owners = self
            .targets
            .iter()
            .filter(|target| self.project_file(&target.source).as_deref() == Some(file))
            .peekable();
        let package = &owners.peek()?.package;
        let mut args = vec!["-p".to_string(), package.clone()];
        args.extend(
            owners
                .filter(|target| &target.package == package)
                .flat_map(|target| target.args.clone()),
        );
        Some(args)
    }

    fn project_file(&self, source: &Path) -> Option<String> {
        relative_to_root(&self.project_root, source).or_else(|| {
            // Cargo resolves symlinks in the folder it starts in.
            let root = fs::canonicalize(&self.project_root).ok()?;
            relative_to_root(&root, &fs::canonicalize(source).ok()?)
        })
    }
}

fn target_args(kinds: &Value, name: &str) -> Option<Vec<String>> {
    let named = |flag: &str| Some(vec![flag.to_string(), name.to_string()]);
    match kinds.as_array()?.first()?.as_str()? {
        "bin" => named("--bin"),
        "test" => named("--test"),
        "example" => named("--example"),
        "bench" => named("--bench"),
        "custom-build" => None,
        _ => Some(vec!["--lib".to_string()]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn package(root: &Path, name: &str, targets: &[(&str, &str, &str)]) -> Value {
        let dir = root.join("crates").join(name);
        let targets: Vec<Value> = targets
            .iter()
            .map(|(kind, target, source)| {
                json!({ "kind": [kind], "name": target, "src_path": dir.join(source) })
            })
            .collect();
        json!({ "name": name, "manifest_path": dir.join("Cargo.toml"), "targets": targets })
    }

    #[test]
    fn members_that_share_a_target_name_stay_apart() {
        let uuid = crate::ipc::generate_uuid_v4();
        let root = std::env::temp_dir().join(format!("lingua-cargo-ws-{uuid}"));
        let deps = root.join("target").join("debug").join("deps");
        fs::create_dir_all(&deps).unwrap();
        let api = ("test", "api", "tests/api.rs");
        let metadata = json!({
            "workspace_root": root,
            "packages": [
                package(&root, "a", &[("lib", "a", "src/lib.rs"), api]),
                package(&root, "b", &[("bin", "b-tool", "src/main.rs"), api]),
            ],
        });
        let workspace = CargoWorkspace::parse(&metadata.to_string(), &root).unwrap();

        let file = |source: &str, binary: &str| {
            workspace.suite_file(source, &format!("target/debug/deps/{binary}"))
        };
        assert_eq!(
            file("src/lib.rs", "a-1").as_deref(),
            Some("crates/a/src/lib.rs")
        );
        assert_eq!(
            file("src/main.rs", "b_tool-1.exe").as_deref(),
            Some("crates/b/src/main.rs")
        );
        assert_eq!(file("tests/api.rs", "api-1"), None);
        for (hash, source) in [
            ("1", "crates/a/tests/api.rs"),
            ("2", r"crates\b\tests\api.rs"),
        ] {
            let dep_info = format!("/x/api-{hash}.d: {source} src/other.rs\n\n");
            fs::write(deps.join(format!("api-{hash}.d")), dep_info).unwrap();
        }
        assert_eq!(
            file("tests/api.rs", "api-1").as_deref(),
            Some("crates/a/tests/api.rs")
        );
        assert_eq!(
            file("tests/api.rs", "api-2").as_deref(),
            Some("crates/b/tests/api.rs")
        );

        let args = |file: &str| workspace.scope_args(file).map(|args| args.join(" "));
        assert_eq!(args("crates/a/src/lib.rs").as_deref(), Some("-p a --lib"));
        assert_eq!(
            args("crates/b/src/main.rs").as_deref(),
            Some("-p b --bin b-tool")
        );
        assert_eq!(
            args("crates/b/tests/api.rs").as_deref(),
            Some("-p b --test api")
        );
        assert_eq!(args("src/lib.rs"), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_plain_package_is_not_a_workspace() {
        let root = std::env::temp_dir();
        let dir = root.join("crates").join("a");
        let metadata = |workspace_root: &Path| {
            let packages = [package(&root, "a", &[("lib", "a", "src/lib.rs")])];
            json!({ "workspace_root": workspace_root, "packages": packages }).to_string()
        };
        assert!(CargoWorkspace::parse(&metadata(&dir), &dir).is_none());
        assert!(CargoWorkspace::parse(&metadata(&root), &dir).is_some());
        assert!(CargoWorkspace::parse("error: no manifest", &dir).is_none());
    }
}
