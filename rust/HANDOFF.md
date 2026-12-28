# Track 1A Handoff

- **Skill to load next**: `rust-anything` skill (`whole-app.md`, `SKILL.md`, and `languages/typescript.md`).
- **Branch**: `feat/rust-cli-track-1a` (branched from `origin/main`).
- **Where the port stands**:
  - Black-box CLI fixtures recorded in [`rust/app-cases/`](./app-cases/) (`416/416` passing on both `node dist/cli/lingua.cjs` and `rust/app/target/release/lingua`).
  - Front door wired in [`rust/app/`](./app/) with **fallback rate `96.2%` (`400/416`)**: root `lingua` (`--help`, `-h`, empty argv, `--version`, `-v`, `--color` validation, unknown command diagnostics) now runs natively in pure Rust via `helpcatalog-rs`, with kill switch `RUST_ANYTHING_UNIT_HELPCATALOG=original`.
  - Wave 0 progress: 8 `src/shared/` leaves ported and gate-passing (`utf8-rs`, `windowscmdshim-rs`, `rustedition-rs`, `redaction-rs`, `httpsensitiveheaders-rs`, `contenthash-rs`, `envvarscopes-rs`, `networkpolicy-rs`), plus `helpcatalog-rs` (9 gated crates total).
- **Key references**:
  - Plan & unit states: [`MAP.md`](./MAP.md)
  - Generated crate state: [`PORT_MAP.md`](./PORT_MAP.md)
  - Architecture decisions: [`DECISIONS.md`](./DECISIONS.md)
  - Domain glossary: [`GLOSSARY.md`](./GLOSSARY.md)
  - Last CLI replay report: [`app-cases/replay-report.md`](./app-cases/replay-report.md)
  - Obligations scope: [`obligations-source.toml`](./obligations-source.toml)
- **Next unit**: Wave 1 (`src/shared/runCapsule.ts` using `utf8-rs`, `contenthash-rs`, `redaction-rs`) and wiring `list utilities` / `completion` / `capsule validate` into `rust/app` to keep driving fallback rate down.
