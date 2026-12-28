// Automatically skipped cases: []
#[test]
fn recorded_cases() {
    trycmd::TestCases::new()
        .register_bin("lingua", std::path::Path::new(env!("CARGO_BIN_EXE_lingua")))
        .case("../app-cases/*.toml");
}
