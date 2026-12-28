# Track 1A Handoff

- **Skill to load next**: `rust-anything` skill (`whole-app.md`, `SKILL.md`, and `languages/typescript.md`).
- **Branch**: `feat/rust-cli-track-1a` (branched from `origin/main`).
- **Where the port stands**:
  - Black-box CLI fixtures recorded in [`rust/app-cases/`](./app-cases/) (`416/416` passing on both `node dist/cli/lingua.cjs` and `rust/app/target/release/lingua`).
  - Front door scaffolded in [`rust/app/`](./app/) with fallback rate `100.0%` (`416/416` passing, 0 commands wired yet).
  - Wave 0 progress: 4 CLI-linked `src/shared/` leaves ported and gate-passing (`utf8-rs`, `windowscmdshim-rs`, `rustedition-rs`, `redaction-rs`).
- **Key references**:
  - Plan & unit states: [`MAP.md`](./MAP.md)
  - Generated crate state: [`PORT_MAP.md`](./PORT_MAP.md)
  - Architecture decisions: [`DECISIONS.md`](./DECISIONS.md)
  - Domain glossary: [`GLOSSARY.md`](./GLOSSARY.md)
  - Last CLI replay report: [`app-cases/replay-report.md`](./app-cases/replay-report.md)
  - Obligations scope: [`obligations-source.toml`](./obligations-source.toml)
- **Next unit**: Finish remaining CLI-linked wave-0 leaves (`src/shared/httpSensitiveHeaders.ts`, `src/shared/contentHash.ts`) and begin wave-1 (`src/shared/runCapsule.ts`), then port & wire the first standalone CLI commands (`--version`, `--help`, `completion`, `list utilities`) into `rust/app`.
