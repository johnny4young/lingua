# Track 1A Handoff

- **Skill to load next**: `rust-anything` skill (`whole-app.md`, `SKILL.md`, and `languages/typescript.md`).
- **Branch**: `feat/rust-cli-track-1a` (branched from `origin/main`).
- **Where the port stands**:
  - Black-box CLI fixtures recorded in [`rust/app-cases/`](./app-cases/) (`416/416` passing on both `node dist/cli/lingua.cjs` and `rust/app/target/release/lingua`).
  - Front door wired in [`rust/app/`](./app/) with **fallback rate `61.5%` (`256/416`)** — **160/416 (38.5%)** CLI cases now run natively in pure Rust:
    - `lingua` (root help/version/unknown), `list` (`list utilities`), and `completion` (`bash`/`zsh`/`fish` + arg validation; `completion install` falls back) via `helpcatalog-rs` (`RUST_ANYTHING_UNIT_HELPCATALOG=original`).
    - `capsule` (`capsule validate` + arg validation; `replay`/`verify`/`verify-suite` fall back) via `runcapsule-rs` (`RUST_ANYTHING_UNIT_RUNCAPSULE=original`).
    - `http` (`http` arg validation + `--env` ENOENT preflight; live HTTP execution falls back) via `httpworkspaceheaders-rs` (`RUST_ANYTHING_UNIT_HTTPWORKSPACEHEADERS=original`).
  - 13 gated Rust crates total: 8 Wave-0 leaves (`utf8-rs`, `windowscmdshim-rs`, `rustedition-rs`, `redaction-rs`, `httpsensitiveheaders-rs`, `contenthash-rs`, `envvarscopes-rs`, `networkpolicy-rs`), 4 Wave-1 shared units (`runcapsule-rs`, `httpworkspacequery-rs`, `httpworkspaceheaders-rs`, `capsuleverification-rs`), and 1 CLI unit (`helpcatalog-rs`).
- **Key references**:
  - Plan & unit states: [`MAP.md`](./MAP.md)
  - Generated crate state: [`PORT_MAP.md`](./PORT_MAP.md)
  - Architecture decisions: [`DECISIONS.md`](./DECISIONS.md)
  - Domain glossary: [`GLOSSARY.md`](./GLOSSARY.md)
  - Last CLI replay report: [`app-cases/replay-report.md`](./app-cases/replay-report.md)
  - Obligations scope: [`obligations-source.toml`](./obligations-source.toml)
- **Next unit**: Port pure utility adapters in `src/shared/utilities/` (`jsonFormat`, `jsonMinify`, `base64`, `urlComponent`, `urlParse`, `hash`, `stringCase`, `slugify`, `lineSort`, `numberBase`, `htmlEntity`, `textStats`) and wire `--command utility` (128 cases, the largest remaining bucket) into `rust/app`.
