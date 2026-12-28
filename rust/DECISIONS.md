# Rust Migration Architecture Decisions (Track 1A — CLI & Shared Leaves)

## ADR-001: Strangler Fig Scope for Track 1A
Status: accepted (2026-12-27)
Context: Phase 0 validated `rust-anything` v6.4.1 and WebKit 26.6 E2E. The `src/cli` surface is isolated from Electron/React (`src/cli/** -> src/renderer/**` is banned) and has clean pure leaf dependencies in `src/shared/`.
Decision: Start the Rust migration with Track 1A: establish black-box CLI fixtures in `rust/app-cases/`, scaffold the Rust CLI front-door in `rust/app/` delegating unported commands to `node dist/cli/lingua.cjs`, and port pure wave-0 leaf modules in `src/shared/` first. Keep the original TypeScript implementation in place as reference until `app lift`.
Consequences: The CLI stays runnable at every step with 100% black-box replay parity; Electron desktop and renderer code are untouched in Track 1A.

## ADR-002: Licensing and Third-Party Crate Policy
Status: accepted (2026-12-27)
Context: Lingua is licensed under `FSL-1.1-MIT` (`LICENSE`). `AGENTS.md` forbids copying code from GPL/AGPL projects and requires permissive, auditable runtime dependencies.
Decision: Every Rust crate authored under `rust/` declares `license-file = "../../LICENSE"` (FSL-1.1-MIT). All third-party Cargo dependencies must use OSI-permissive or weak-copyleft licenses approved for Lingua (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Zlib, Unicode-3.0, CC0-1.0, Unlicense, MPL-2.0); GPL, AGPL, LGPL, SSPL, BUSL, and proprietary crates are forbidden.
Consequences: Every wave checkpoint audits `cargo metadata` licenses across all workspace crates before merge.

## ADR-003: CLI Black-Box Equivalence Bar
Status: accepted (2026-12-27)
Context: Downstream CI scripts depend on Lingua CLI exit codes (0, 1, 2, 3, 4, 5, 6), structured `--json` error envelopes, ANSI `--color` policy, and exact stdout/stderr contracts.
Decision: Record black-box trycmd fixtures in `rust/app-cases/` with exact stdout, stderr, and exit-code matching (`--stderr exact`). Keep fixtures deterministic without `...` line wildcards; normalize only genuinely volatile wall-clock durations when needed via named regex normalizers.
Consequences: Both the original bundle (`dist/cli/lingua.cjs`) and the Rust front-door (`rust/app`) must pass 100% of `rust/app-cases/` on `rust-anything app replay`.

## ADR-004: Wave-0 Shared Units Scaffold Strategy
Status: accepted (2026-12-27)
Context: Pure wave-0 modules in `src/shared/` (`utf8`, `windowsCmdShim`, `rustEdition`, `redaction`, `httpSensitiveHeaders`) are direct or transitive dependencies of `src/cli` with zero internal or external dependencies.
Decision: Bridge each wave-0 unit with `--end-state scaffold` (napi-rs) so `record`, `diff`, `bench`, and `gate` verify exact JS/TS parity against Node 26 before `app lift` converts them into plain Rust libraries inside `rust/app`. Do not run `rust-anything enable` on TS sources during Track 1A; keep original TS untouched.
Consequences: Each unit achieves independent `diff` (N/N), `bench`, `gate`, and fresh-agent review proof without destabilizing the Electron/web TypeScript build.

## ADR-005: Checkpoints and Tooling Integration
Status: accepted (2026-12-27)
Context: Lingua's preflight runs `oxlint`, `tsc`, `typecheck:tests`, `check:i18n`, `check:licenses`, `check:deadcode`, and Vitest. Generated `rust-anything` CJS/TS bindings under `rust/` must not break JS/TS linting or dead-code gates.
Decision: Keep `rust/` isolated from JS/TS lint/format/deadcode scanners (ignore `rust/` in `.oxlintrc.json` and ignore Rust build artifacts in `.gitignore`), while running Cargo fmt, clippy `-D warnings`, `cargo test`, `rust-anything gate`, `rust-anything app replay`, `pnpm test -- --run`, and `pnpm run preflight` at each wave checkpoint.
Consequences: Zero regressions in existing Node/Electron/Web CI gates while Rust crates advance independently.
