//! Maps `cargo test` output and scopes to the packages of a Cargo workspace.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use regex::Regex;
use serde_json::Value;

use crate::fs_permissions::normalize_lexical_path;
use crate::project_test_reports::relative_to_root;
use crate::runners::{ActiveRun, run_command_bounded_limit};

const METADATA_TIMEOUT: Duration = Duration::from_secs(10);
/// A package takes about 5 KB, and more with many targets or features.
const METADATA_LIMIT_BYTES: usize = 64 * 1024 * 1024;

/// A `workspace` table, or a key that points at or inherits from one.
static WORKSPACE_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^\s*(?:\[\s*)?["']?workspace["']?\s*[\].=]"#).expect("workspace key regex")
});

#[derive(Default)]
pub enum CargoLayout {
    #[default]
    Package,
    Workspace(CargoWorkspace),
    /// A workspace whose members are not known, with the reason.
    Unreadable(String),
}

impl CargoLayout {
    pub fn load(
        cargo: &Path,
        project_root: &Path,
        env: &HashMap<String, String>,
        active: &Arc<ActiveRun>,
    ) -> Self {
        let reason = match read_metadata(cargo, project_root, env, active) {
            Ok(metadata) => match CargoWorkspace::parse(&metadata, project_root) {
                Some(layout) => return layout,
                None => "cargo metadata returned unexpected data.".to_string(),
            },
            Err(reason) => reason,
        };
        if may_be_in_workspace(project_root) {
            Self::Unreadable(reason)
        } else {
            Self::Package
        }
    }

    pub fn workspace(&self) -> Option<&CargoWorkspace> {
        match self {
            Self::Workspace(workspace) => Some(workspace),
            _ => None,
        }
    }
}

fn read_metadata(
    cargo: &Path,
    project_root: &Path,
    env: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Result<String, String> {
    let out = run_command_bounded_limit(
        cargo,
        &["metadata", "--no-deps", "--format-version", "1"],
        Some(project_root),
        env,
        None,
        METADATA_TIMEOUT,
        Some(active),
        METADATA_LIMIT_BYTES,
    )?;
    if out.timed_out {
        return Err("cargo metadata did not finish in time.".to_string());
    }
    if out.stdout_truncated {
        return Err("cargo metadata returned too much data.".to_string());
    }
    if out.exit_code != 0 {
        return Err(out.stderr.trim().to_string());
    }
    Ok(out.stdout)
}

/// Used only when cargo cannot answer, so an excluded package below a workspace counts too.
fn may_be_in_workspace(project_root: &Path) -> bool {
    project_root.ancestors().any(|dir| {
        fs::read_to_string(dir.join("Cargo.toml"))
            .is_ok_and(|manifest| WORKSPACE_KEY_RE.is_match(&manifest))
    })
}

struct CargoTarget {
    package_spec: String,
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
    fn parse(metadata: &str, project_root: &Path) -> Option<CargoLayout> {
        let metadata: Value = serde_json::from_str(metadata).ok()?;
        let workspace_root = PathBuf::from(metadata["workspace_root"].as_str()?);
        let packages = metadata["packages"].as_array()?;
        let mut targets = Vec::new();
        let mut is_plain_package = packages.len() == 1;
        for package in packages {
            let package_spec = package_spec(package["id"].as_str()?);
            let package_dir = Path::new(package["manifest_path"].as_str()?).parent()?;
            is_plain_package &= package_dir == workspace_root;
            for target in package["targets"].as_array()? {
                let target_name = target["name"].as_str()?;
                let Some(args) = target_args(&target["kind"], target_name) else {
                    continue;
                };
                targets.push(CargoTarget {
                    package_spec: package_spec.clone(),
                    package_dir: package_dir.to_path_buf(),
                    crate_name: target_name.replace('-', "_"),
                    args,
                    source: PathBuf::from(target["src_path"].as_str()?),
                });
            }
        }
        if is_plain_package {
            return Some(CargoLayout::Package);
        }
        Some(CargoLayout::Workspace(Self {
            project_root: project_root.to_path_buf(),
            workspace_root,
            targets,
        }))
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
        let package = &owners.peek()?.package_spec;
        let mut args = vec!["-p".to_string(), package.clone()];
        args.extend(
            owners
                .filter(|target| &target.package_spec == package)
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

/// The id tells a member from a dependency with the same name. Before Cargo 1.77 it was
/// `name version (source)`, which `-p` does not accept.
fn package_spec(id: &str) -> String {
    let mut parts = id.split(' ');
    match (parts.next(), parts.next()) {
        (Some(name), Some(version)) => format!("{name}@{version}"),
        _ => id.to_string(),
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
        json!({ "id": format!("path+file:///x/{name}#0.1.0"), "manifest_path": dir.join("Cargo.toml"), "targets": targets })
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
        let layout = CargoWorkspace::parse(&metadata.to_string(), &root).unwrap();
        let workspace = layout.workspace().unwrap();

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
        assert_eq!(
            args("crates/a/src/lib.rs").as_deref(),
            Some("-p path+file:///x/a#0.1.0 --lib")
        );
        assert_eq!(
            args("crates/b/src/main.rs").as_deref(),
            Some("-p path+file:///x/b#0.1.0 --bin b-tool")
        );
        assert_eq!(
            args("crates/b/tests/api.rs").as_deref(),
            Some("-p path+file:///x/b#0.1.0 --test api")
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
        let layout = |text: &str| CargoWorkspace::parse(text, &dir);
        assert!(matches!(
            layout(&metadata(&dir)),
            Some(CargoLayout::Package)
        ));
        assert!(matches!(
            layout(&metadata(&root)),
            Some(CargoLayout::Workspace(_))
        ));
        assert!(layout("error: no manifest").is_none());
    }

    #[test]
    fn old_package_ids_become_a_spec_that_cargo_accepts() {
        let id = "path+file:///my%20app/a#mini-a@0.1.0";
        assert_eq!(package_spec(id), id);
        assert_eq!(package_spec("a 0.1.0 (path+file:///my app/a)"), "a@0.1.0");
    }

    #[test]
    fn a_failed_metadata_call_only_blocks_workspaces() {
        let uuid = crate::ipc::generate_uuid_v4();
        let root = std::env::temp_dir().join(format!("lingua-cargo-layout-{uuid}"));
        let member = root.join("crates").join("a");
        fs::create_dir_all(&member).unwrap();
        let load = |dir: &Path| {
            let missing = root.join("no-cargo");
            CargoLayout::load(&missing, dir, &HashMap::new(), &Arc::new(ActiveRun::new()))
        };
        let package = "[package]\nname = \"a\"\ndescription = \"workspace = 1\"\n# [workspace]\n";
        fs::write(member.join("Cargo.toml"), package).unwrap();
        assert!(matches!(load(&member), CargoLayout::Package));
        for table in [
            "[workspace]",
            " [ workspace.package ]",
            "workspace.members = []",
        ] {
            fs::write(root.join("Cargo.toml"), table).unwrap();
            assert!(matches!(load(&root), CargoLayout::Unreadable(_)), "{table}");
            assert!(matches!(load(&member), CargoLayout::Unreadable(_)));
        }
        let _ = fs::remove_dir_all(&root);
    }
}
