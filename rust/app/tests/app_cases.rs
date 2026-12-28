#[test]
fn version_flags_print_the_package_version() {
    let package: serde_json::Value =
        serde_json::from_str(include_str!("../../../package.json")).expect("parse package.json");
    let expected = format!(
        "{}\n",
        package["version"].as_str().expect("package version")
    );
    for flag in ["--version", "-v"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_lingua"))
            .arg(flag)
            .output()
            .expect("run lingua");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), expected);
    }
}

#[cfg(unix)]
mod unix_cases {
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempHome(PathBuf);

    impl TempHome {
        fn new() -> Self {
            let pid = std::process::id();
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let dir = std::env::temp_dir().join(format!("lingua-trycmd-home-{pid}-{nanos}"));
            std::fs::create_dir_all(&dir).expect("create disposable HOME for trycmd");
            Self(dir)
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn command_on_path(name: &str) -> bool {
        let Some(path_var) = std::env::var_os("PATH") else {
            return false;
        };
        std::env::split_paths(&path_var).any(|dir| dir.join(name).is_file())
    }

    #[test]
    fn recorded_cases() {
        let temp_home = TempHome::new();
        let cases = trycmd::TestCases::new();
        cases
            .register_bin("lingua", Path::new(env!("CARGO_BIN_EXE_lingua")))
            .env("HOME", temp_home.0.to_string_lossy().as_ref())
            .env("SHELL", "/bin/zsh")
            .case("../app-cases/*.toml");

        // `example-008/009/010-completion` assert exact host shell detection
        // (`bash` + `zsh`, without `fish`). Skip only those 3 on hosts whose
        // installed shells differ from the recording host.
        if !command_on_path("bash") || !command_on_path("zsh") || command_on_path("fish") {
            cases
                .skip("../app-cases/example-008-completion.toml")
                .skip("../app-cases/example-009-completion.toml")
                .skip("../app-cases/example-010-completion.toml");
        }

        // These record the version of the release they were captured on;
        // `version_flags_print_the_package_version` covers every other one.
        let recorded = include_str!("../../app-cases/version-short.stdout").trim();
        if recorded != env!("LINGUA_CLI_VERSION") {
            cases
                .skip("../app-cases/example-005-version.toml")
                .skip("../app-cases/version-short.toml");
        }
    }
}
