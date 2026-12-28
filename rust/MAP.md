# Rust Migration Map (Track 1A — Lingua CLI & Shared Leaves)

- **Goal**: Migrate `src/cli` and its pure `src/shared` dependency chain to a standalone pure-Rust binary (`rust/app`) via Strangler Fig, keeping 100% black-box CLI replay parity (`rust/app-cases/`) and `FSL-1.1-MIT` compliance.
- **Status**: **Lifted — standalone pure-Rust CLI binary (`rust/app/target/release/lingua`, 8.9 MB LTO)** with zero Node fallback (`original.rs` and kill switches removed), `obligations --check` at **0 blockers**, and **444/444** CLI cases passing with `dist/cli` hidden.
- **Decisions**: See [`DECISIONS.md`](./DECISIONS.md) (ADR-001 through ADR-015).
- **Glossary**: See [`GLOSSARY.md`](./GLOSSARY.md).
- **Generated state**: See [`PORT_MAP.md`](./PORT_MAP.md) (`rust-anything map --write`).

## Standalone Binary & Black-Box Fixtures

| Surface | Path | State | Evidence |
| --- | --- | --- | --- |
| CLI black-box fixtures | `rust/app-cases/` (`rust/cli-inputs.jsonl`) | done | 444/444 passed (`--sandbox --stderr exact`; normalizers `home`, `duration`, `createdAt`) |
| Standalone pure-Rust CLI | `rust/app/` | lifted | 444/444 passed with `dist/cli` hidden; `cargo test` runs 18 unit tests + 444 `trycmd` cases (`tests/app_cases.rs`); 3.9–4.0 ms vs 56.6–67.4 ms Node (14.5×–17.0× faster) |
| Obligations registry | `rust/obligations-bindings.toml`, `rust/obligations-decisions.toml` | closed | `rust-anything obligations . --check`: **0 blockers** (19 bound, 502 waived, 6 families attested; ADR-006..ADR-014) |

## Wave 0 — Pure `src/shared/` Leaves

| Unit | Crate | State | Evidence |
| --- | --- | --- | --- |
| `src/shared/utf8.ts` | `rust/utf8-rs` | done | `diff` 931/931 exact; `gate` passed (350 held-out, 100% coverage) |
| `src/shared/windowsCmdShim.ts` | `rust/windowscmdshim-rs` | lifted | `diff` 609/609 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/rustEdition.ts` | `rust/rustedition-rs` | lifted | `diff` 252/252 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/redaction.ts` | `rust/redaction-rs` | done | `diff` 678/678 exact; `gate` passed (150 held-out, 100% coverage) |
| `src/shared/httpSensitiveHeaders.ts` | `rust/httpsensitiveheaders-rs` | done | `diff` 50/50 exact; `gate` passed (24 held-out, 100% coverage) |
| `src/shared/contentHash.ts` | `rust/contenthash-rs` | done | `diff` 230/230 exact; `gate` passed (95 held-out; `computeBytesHash` kept in TS) |
| `src/shared/envVarScopes.ts` | `rust/envvarscopes-rs` | lifted | `diff` 929/929 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/networkPolicy.ts` | `rust/networkpolicy-rs` | done | `diff` 288/288 exact; `gate` passed (87 held-out; 3 tuple-typed helpers kept in TS) |

## Wave 1 — Shared Core Units

| Unit | Crate | State | Evidence |
| --- | --- | --- | --- |
| `src/shared/runCapsule.ts` | `rust/runcapsule-rs` | lifted | `diff` 758/758 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/httpWorkspaceQuery.ts` | `rust/httpworkspacequery-rs` | done | `diff` 804/804 exact; `gate` passed (364 held-out, 100% coverage) |
| `src/shared/httpWorkspaceHeaders.ts` | `rust/httpworkspaceheaders-rs` | lifted | `diff` 1468/1468 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/capsuleVerification.ts` | `rust/capsuleverification-rs` | lifted | `diff` 411/411 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/utilities/urlComponent.ts` | `rust/urlcomponent-rs` | lifted | `diff` 530/530 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/utilities/qrCapacity.ts` | `rust/qrcapacity-rs` | done | `diff` 434/434 exact; `gate` passed (116 held-out, 100% coverage) |
| `src/shared/utilities/stringInspect.ts` | `rust/stringinspect-rs` | done | `diff` 438/438 exact; `gate` passed (93 held-out; `stringInspectAdapter` kept in TS) |
| `src/shared/reproPolicy.ts` | `rust/repropolicy-rs` | lifted | `diff` 1776/1776 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/sensitiveQueryParam.ts` | `rust/sensitivequeryparam-rs` | lifted | `diff` 257/257 exact; `gate` passed; pure library crate linked by `rust/app` |
| `src/shared/utilities/cronPhrase.ts` | `rust/cronphrase-rs` | lifted | `diff` 590/590 exact; `gate` passed; pure library crate linked by `rust/app` |

## CLI Units & Commands (100% Pure Rust)

| Unit | Crate | Command(s) | State | Evidence |
| --- | --- | --- | --- | --- |
| `src/cli/helpCatalog.ts` | `rust/helpcatalog-rs` | `lingua`, `list`, `completion` (including `completion install`) | lifted | `diff` 1/1 exact; `gate` passed; pure library crate; 0% fallback |
| `src/shared/runCapsule.ts` | `rust/runcapsule-rs` | `capsule` (`validate`, `replay`, `verify`, `verify-suite` across all 7 languages) | lifted | Pure library crate; 0% fallback |
| `src/shared/httpWorkspaceHeaders.ts` | `rust/httpworkspaceheaders-rs` | `http` (`http run` via `ureq 3`, SSRF guard with DNS pinning, manual redirects, `gzip`/`deflate`/`br`, captures, assertions, secret scrubbing) | lifted | Pure library crate; 24/24 live differential HTTP cases matched; 0% fallback |
| `src/shared/utilities/urlComponent.ts` | `rust/urlcomponent-rs` | `utility` (all 24 adapters + `line-sort numeric=true` via ICU4X + `cron-phrase` via `cronphrase-rs`) | lifted | Pure library crate; 0% fallback |
| `src/shared/reproPolicy.ts` | `rust/repropolicy-rs` | `repro` (`pack`, `review`, `run`, secret detection, `0700` `O_EXCL` staging, macOS Seatbelt `sandbox-exec`) | lifted | Pure library crate; 30/30 live differential repro cases matched; 0% fallback |
| `src/shared/sensitiveQueryParam.ts` | `rust/sensitivequeryparam-rs` | `project` (`check` HTTP schema diagnostics, degraded-block reporting, HTTP & multi-engine SQL secret detection) | lifted | Pure library crate; 0% fallback |
| `src/shared/envVarScopes.ts` | `rust/envvarscopes-rs` | `run` (multi-language runner across `js`/`ts`/`py`/`go`/`rs`/`rb`/`lua` + project roots) | lifted | Pure library crate; 0% fallback |

## Out of Scope for Track 1A

- Electron main/preload/renderer (`src/main/`, `src/preload/`, `src/renderer/`), `website/`, `license-server/`, `update-server/`.
- Packaging/distribution cutover of the Rust CLI binary (Node `src/cli/` remains untouched as reference until cutover is decided).
