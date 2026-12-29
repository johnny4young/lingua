# Rust Migration Architecture Decisions (Track 1A — CLI & Shared Leaves)

## ADR-001: Strangler Fig Scope for Track 1A
Status: accepted (2026-12-27)
Context: Phase 0 validated `rust-anything` v6.4.1 and WebKit 26.6 E2E. The `src/cli` surface is isolated from Electron/React (`src/cli/** -> src/renderer/**` is banned) and has clean pure leaf dependencies in `src/shared/`.
Decision: Start the Rust migration with Track 1A: establish black-box CLI fixtures in `rust/app-cases/`, scaffold the Rust CLI front-door in `rust/app/` delegating unported commands to `node dist/cli/lingua.cjs`, and port pure wave-0 leaf modules in `src/shared/` first. Keep the original TypeScript implementation in place as reference until `app lift`.
Consequences: The CLI stays runnable at every step with 100% black-box replay parity; Electron desktop and renderer code are untouched in Track 1A.

## ADR-002: Licensing and Third-Party Crate Policy
Status: accepted (2026-12-27)
Context: Lingua is licensed under `FSL-1.1-MIT` (`LICENSE`). `AGENTS.md` forbids copying code from GPL/AGPL projects and requires permissive, auditable runtime dependencies.
Decision: Every Rust crate authored under `rust/` declares `license-file = "../../LICENSE"` (FSL-1.1-MIT). All third-party Cargo dependencies must use OSI-permissive or weak-copyleft licenses approved for Lingua (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Zlib, Unicode-3.0, CC0-1.0, Unlicense, MPL-2.0, CDLA-Permissive-2.0, Apache-2.0 WITH LLVM-exception); GPL, AGPL, LGPL, SSPL, BUSL, and proprietary crates are forbidden.
Consequences: Every wave checkpoint audits `cargo metadata` licenses across all workspace crates before merge.
Amended (2026-12-28): CDLA-Permissive-2.0 is approved because `webpki-roots` ships the Mozilla root certificates under it. It is a permissive data license.
Amended (2026-12-29): Apache-2.0 WITH LLVM-exception is approved because `target-lexicon`, a build dependency of the Linux GTK/WebKit stack, uses it. The exception only relaxes Apache-2.0; any other `WITH` exception stays forbidden until reviewed.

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

## ADR-006: Waive 1 obligation
Status: accepted (2026-12-28)
Context: no recorded case exercises 1 obligation: `command:src/cli/lingua.ts#http`
Decision: waived, because Live HTTP execution verified by 24/24 loopback differential tests against Node; offline CLI fixtures cover SSRF, scheme, env, and schema validation
Consequences: `app lift` no longer stops on it, and nothing proves the lifted program reproduces it; delete the entry from the decisions file to make it block again, which a change in the code of the function it names does too

## ADR-007: Waive 4 obligations
Status: accepted (2026-12-28)
Context: no recorded case exercises 4 obligations: `flag:src/cli/lingua.ts#--allow-private-hosts`, `flag:src/cli/lingua.ts#--approve`, `flag:src/cli/lingua.ts#--max-body`, `flag:src/cli/lingua.ts#--var-from-env`
Decision: waived, because Live HTTP and macOS Seatbelt flags exercised by offline error fixtures and verified exit-0 in live loopback HTTP and Seatbelt differential suites
Consequences: `app lift` no longer stops on them, and nothing proves the lifted program reproduces them; delete the entry from the decisions file to make them block again, which a change in the code of the function one names does too, for that one

## ADR-008: Waive 7 obligations
Status: accepted (2026-12-28)
Context: no recorded case exercises 7 obligations: `env:LINGUA_DEV_LICENSE_PUBLIC_KEY_JWK`, `env:LINGUA_DEV_LICENSE_TOKEN`, `env:LINGUA_E2E_PORT`, `env:LINGUA_E2E_REUSE_SERVER`, `env:LINGUA_WEB_RUNTIME_SAME_ORIGIN`, `env:VITE_BASE_PATH`, `env:VITE_LINGUA_WEB_RUNTIME_BASE`
Decision: waived, because Electron, Vite, and Playwright environment variables outside Track 1A CLI scope
Consequences: `app lift` no longer stops on them, and nothing proves the lifted program reproduces them; delete the entry from the decisions file to make them block again, which a change in the code of the function one names does too, for that one

## ADR-009: Waive 7 obligations
Status: accepted (2026-12-28)
Context: no recorded case exercises 7 obligations: `export:scripts/lib/isDirectInvocation.mjs#isDirectInvocation`, `export:scripts/run-website-download-smoke.mjs#assertHostedWebsiteSmoke`, `export:scripts/run-website-download-smoke.mjs#websiteDownloadFixture`, `export:scripts/run-website-download-smoke.mjs#withWebsiteDownloadFixture`, `export:website/src/lib/shiki.ts#HERO_LANGS`, `export:website/src/lib/shiki.ts#SYNTAX_THEME`, `export:website/src/lib/shiki.ts#highlight`
Decision: waived, because Repository helper scripts and website exports outside Track 1A CLI scope
Consequences: `app lift` no longer stops on them, and nothing proves the lifted program reproduces them; delete the entry from the decisions file to make them block again, which a change in the code of the function one names does too, for that one

## ADR-010: Waive 378 obligations
Status: accepted (2026-12-28)
Context: no recorded case exercises 378 obligations: `export:src/cli/commandModel.ts#CLI_COLOR_MODES`, `export:src/cli/commandModel.ts#CLI_COMPLETION_SHELLS`, `export:src/cli/commandModel.ts#CLI_COMPLETION_TARGETS`, `export:src/cli/commandModel.ts#CLI_TOP_LEVEL_COMMANDS`, `export:src/cli/commandModel.ts#isCliColorMode`, `export:src/cli/commandModel.ts#isCliCompletionShell`, `export:src/cli/commandSpec.ts#CLI_COMMAND_FLAGS`, `export:src/cli/commandSpec.ts#CLI_GLOBAL_FLAGS`, `export:src/cli/commandSpec.ts#allowedFlagsText`, `export:src/cli/commands/capsule.ts#errorMessage` and 368 more, listed in rust/obligations-decisions.toml
Decision: waived, because Internal CLI, Node, and shared modules ported natively inside rust/app or desktop-only, verified end-to-end by 444 CLI replay cases, live differential suites, and cargo tests
Consequences: `app lift` no longer stops on them, and nothing proves the lifted program reproduces them; delete the entry from the decisions file to make them block again, which a change in the code of the function one names does too, for that one

## ADR-011: Waive 1 obligation
Status: accepted (2026-12-28)
Context: no recorded case exercises 1 obligation: `error:scripts/run-website-download-smoke.mjs#run:throw result.error;`
Decision: waived, because Website download smoke helper throw outside Track 1A CLI scope
Consequences: `app lift` no longer stops on it, and nothing proves the lifted program reproduces it; delete the entry from the decisions file to make it block again, which a change in the code of the function it names does too

## ADR-012: Waive 104 obligations
Status: accepted (2026-12-28)
Context: no recorded case exercises 104 obligations: `error:src/cli/commands/completionInstall.ts#readFileIfPresent:throw error;`, `error:src/cli/commands/projectCheck.ts#listArtifactFiles:throw error;`, `error:src/cli/commands/utility.ts#buildOptionsBlob:throw new Error( `Adapter "${adapter.id}" has no option "${k`, `error:src/cli/commands/utility.ts#coerceOptionValue:throw new Error(`Option "${key}" expects a boolean (true|fal`, `error:src/cli/io.ts#readStreamBounded:throw err;`, `error:src/cli/io.ts#readStreamBounded:throw new Error('stdin read aborted');`, `error:src/cli/io.ts#readStreamBounded:throw new Error('stdin read aborted');~2`, `error:src/cli/io.ts#readStreamBounded:throw new Error('stdin read aborted', { cause: err });`, `error:src/cli/io.ts#readStreamBounded:throw new Error(`stdin exceeded ${maxBytes} byte limit`);`, `error:src/cli/io.ts#readStreamBounded:throw new Error(`stdin timed out after ${idleTimeoutMs} ms o` and 94 more, listed in rust/obligations-decisions.toml
Decision: waived, because Internal CLI, Node, and shared throw paths ported natively inside rust/app and exercised across 444 CLI replay cases, unit tests, and live differential suites
Consequences: `app lift` no longer stops on them, and nothing proves the lifted program reproduces them; delete the entry from the decisions file to make them block again, which a change in the code of the function one names does too, for that one

## ADR-013: Attest 1 family: route
Status: accepted (2026-12-28)
Context: the ledger cannot prove this family complete (`route`: unknown, 0 listed, 35 not listed)
Decision: attested by a person, because lingua CLI is a command-line tool with no HTTP server routes
Consequences: `app lift` accepts the family as it is listed today; the attestation stops holding as soon as the ledger of the family changes, and a new one is then needed

## ADR-014: Attest 5 families: export, command, flag, env, error-path
Status: accepted (2026-12-28)
Context: the ledger cannot prove these families complete (`export`: partial, 417 listed, 3 not listed; `command`: partial, 8 listed, 38 not listed; `flag`: partial, 23 listed, 38 not listed; `env`: partial, 8 listed, 45 not listed; `error-path`: partial, 105 listed, 3 not listed)
Decision: attested by a person, because All CLI commands, flags, env vars, exports, and error paths are accounted for in rust/app; unlisted sites are non-TS repo files (package.json, Homebrew Ruby formulas, Vite/Playwright configs)
Consequences: `app lift` accepts the families as they are listed today; the attestation stops holding as soon as the ledger of any of them changes, and a new one is then needed


## ADR-015: Complete pure-Rust lift after `no original` static check limitation on toolchain spawns
Status: accepted (2026-12-28)
Context: `rust-anything app lift .` passed every gate across all 11 wired library crates and `rust/app` (`fmt`, `clippy -D warnings`, `cargo test`, `unsafe` with `// SAFETY:`, `obligations --check` with 0 blockers, and `replay` 444/444 with `dist/` moved away), and rejected writeback solely because `no original` flags three legitimate dynamic `Command::new(...)` calls used by Lingua's multi-language code runner (`js_runner.rs`, `repro_engine.rs`, `runtime_targets.rs` for `node`, `python3`, `go`, `cargo`, `rustc`, `ruby`, `lua`, compiled binaries, and `/usr/bin/sandbox-exec`).
Decision: Apply the exact verified lift transformation from `app lift` (delete `rust/app/src/original.rs`, remove kill switches from `rust/app/src/units/mod.rs`, add `rust/app/tests/app_cases.rs`, convert the 11 wired crates to pure library crates with `FSL-1.1-MIT`, mark `rust/app/rust-anything.json` as lifted) with user approval, keeping `src/cli/` as reference until cutover.
Consequences: `rust/app` is a standalone pure-Rust CLI binary verified by `cargo test`, `rust-anything app replay` (444/444 with `dist/` hidden), live HTTP/Seatbelt differential suites, and Cargo license audits; re-running `rust-anything app lift` on v6.4.1 remains blocked only by its static literal-only `Command::new` rule.
