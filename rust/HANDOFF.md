# Track 1A Handoff

- **Skill to load next**: `rust-anything` skill (`whole-app.md`, `SKILL.md`, and `languages/typescript.md`).
- **Branch**: `feat/rust-cli-track-1a` (branched from `origin/main`).
- **Where the port stands**:
  - Black-box CLI fixtures recorded in [`rust/app-cases/`](./app-cases/) (`416/416` passing on both `node dist/cli/lingua.cjs` and `rust/app/target/release/lingua`).
  - Front door wired in [`rust/app/`](./app/) with **fallback rate `76.9%` (`320/416`)** — 96/416 CLI cases now run natively in pure Rust:
    - Root `lingua` (`--help`, `-h`, empty argv, `--version`, `-v`, `--color` validation, unknown command diagnostics) via `helpcatalog-rs` (`RUST_ANYTHING_UNIT_HELPCATALOG=original`).
    - `capsule` (`capsule validate` + subcommand/flag validation) via `runcapsule-rs` (`RUST_ANYTHING_UNIT_RUNCAPSULE=original`); `replay`, `verify`, and `verify-suite` still fall back to Node.
  - 11 gated Rust crates total: 8 Wave-0 leaves (`utf8-rs`, `windowscmdshim-rs`, `rustedition-rs`, `redaction-rs`, `httpsensitiveheaders-rs`, `contenthash-rs`, `envvarscopes-rs`, `networkpolicy-rs`), 2 Wave-1 shared units (`runcapsule-rs`, `httpworkspacequery-rs`), and 1 CLI unit (`helpcatalog-rs`).
- **Key references**:
  - Plan & unit states: [`MAP.md`](./MAP.md)
  - Generated crate state: [`PORT_MAP.md`](./PORT_MAP.md)
  - Architecture decisions: [`DECISIONS.md`](./DECISIONS.md)
  - Domain glossary: [`GLOSSARY.md`](./GLOSSARY.md)
  - Last CLI replay report: [`app-cases/replay-report.md`](./app-cases/replay-report.md)
  - Obligations scope: [`obligations-source.toml`](./obligations-source.toml)
- **Next unit**: Remaining Wave 1 units (`httpWorkspaceHeaders`, `httpWorkspaceCaptures`, `capsuleVerification`) and wiring `list utilities`, `completion`, and `utility` pure transforms into `rust/app`.
