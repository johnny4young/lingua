# Rust Migration Map (Track 1A — Lingua CLI & Shared Leaves)

- **Goal**: Migrate `src/cli` and its pure `src/shared` dependency chain to a standalone Rust binary (`rust/app`) via Strangler Fig, keeping 100% black-box CLI replay parity (`rust/app-cases/`) and `FSL-1.1-MIT` compliance.
- **Decisions**: See [`DECISIONS.md`](./DECISIONS.md) (ADR-001 through ADR-005).
- **Glossary**: See [`GLOSSARY.md`](./GLOSSARY.md).
- **Generated state**: See [`PORT_MAP.md`](./PORT_MAP.md) (`rust-anything map --write`).

## Front Door & Black-Box Fixtures

| Surface | Path | State | Evidence |
| --- | --- | --- | --- |
| CLI black-box fixtures | `rust/app-cases/` (`rust/cli-inputs.jsonl`) | done | 416/416 passed (`--sandbox --stderr exact`) |
| CLI Rust front-door | `rust/app/` | active | 416/416 passed (**0.0% fallback**, 416/416 cases answered natively in Rust; 17x–25x faster cold start than Node) |

## Wave 0 — Pure `src/shared/` Leaves

| Unit | Crate | State | Evidence |
| --- | --- | --- | --- |
| `src/shared/utf8.ts` | `rust/utf8-rs` | done | `diff` 931/931 exact; `gate` passed (350 held-out, 100% coverage) |
| `src/shared/windowsCmdShim.ts` | `rust/windowscmdshim-rs` | done | `diff` 609/609 exact; `gate` passed (227 held-out, 100% coverage) |
| `src/shared/rustEdition.ts` | `rust/rustedition-rs` | done | `diff` 252/252 exact; `gate` passed (95 held-out; 2 tuple-typed helpers kept in TS) |
| `src/shared/redaction.ts` | `rust/redaction-rs` | done | `diff` 678/678 exact; `gate` passed (150 held-out, 100% coverage) |
| `src/shared/httpSensitiveHeaders.ts` | `rust/httpsensitiveheaders-rs` | done | `diff` 50/50 exact; `gate` passed (24 held-out, 100% coverage) |
| `src/shared/contentHash.ts` | `rust/contenthash-rs` | done | `diff` 230/230 exact; `gate` passed (95 held-out; `computeBytesHash` kept in TS) |
| `src/shared/envVarScopes.ts` | `rust/envvarscopes-rs` | done | `diff` 929/929 exact; `gate` passed (216 held-out, 100% coverage) |
| `src/shared/networkPolicy.ts` | `rust/networkpolicy-rs` | done | `diff` 288/288 exact; `gate` passed (87 held-out; 3 tuple-typed helpers kept in TS) |

## Wave 1 — Shared Core Units

| Unit | Crate | State | Evidence |
| --- | --- | --- | --- |
| `src/shared/runCapsule.ts` | `rust/runcapsule-rs` | done | `diff` 758/758 exact; `gate` passed (233 held-out; 5 helpers/re-exports kept in TS) |
| `src/shared/httpWorkspaceQuery.ts` | `rust/httpworkspacequery-rs` | done | `diff` 804/804 exact; `gate` passed (364 held-out, 100% coverage) |
| `src/shared/httpWorkspaceHeaders.ts` | `rust/httpworkspaceheaders-rs` | done | `diff` 1468/1468 exact; `gate` passed (464 held-out; `composeRequestHeaders` kept in TS) |
| `src/shared/capsuleVerification.ts` | `rust/capsuleverification-rs` | done | `diff` 411/411 exact; `gate` passed (176 held-out) |
| `src/shared/utilities/urlComponent.ts` | `rust/urlcomponent-rs` | done | `diff` 530/530 exact; `gate` passed (186 held-out; 2 adapter objects kept in TS) |
| `src/shared/utilities/qrCapacity.ts` | `rust/qrcapacity-rs` | done | `diff` 434/434 exact; `gate` passed (116 held-out, 100% coverage) |
| `src/shared/utilities/stringInspect.ts` | `rust/stringinspect-rs` | done | `diff` 438/438 exact; `gate` passed (93 held-out; `stringInspectAdapter` kept in TS) |
| `src/shared/reproPolicy.ts` | `rust/repropolicy-rs` | done | `diff` 1776/1776 exact; `gate` passed (456 held-out; 4 tuple/object exports kept in TS) |
| `src/shared/sensitiveQueryParam.ts` | `rust/sensitivequeryparam-rs` | done | `diff` 257/257 exact; `gate` passed (99 held-out, 100% coverage) |
| `src/shared/utilities/cronPhrase.ts` | `rust/cronphrase-rs` | done | `diff` 590/590 exact; `gate` passed (93 held-out, 98% coverage) |
| `src/shared/httpWorkspaceCaptures.ts` | planned | open | Next Wave 2 HTTP workspace unit |

## CLI Units & Wired Commands

| Unit | Crate | Command(s) | State | Evidence |
| --- | --- | --- | --- | --- |
| `src/cli/helpCatalog.ts` | `rust/helpcatalog-rs` | `lingua`, `list`, `completion` (including `completion install`) | done | `diff` 1/1 exact; `gate` passed; wired into `rust/app` (`RUST_ANYTHING_UNIT_HELPCATALOG=original`) |
| `src/shared/runCapsule.ts` | `rust/runcapsule-rs` | `capsule` (`validate`, `replay`, `verify`, `verify-suite` 100% native across all 7 languages, captured & `--target` modes, containment & suite budgets) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_RUNCAPSULE=original`); zero fallback |
| `src/shared/httpWorkspaceHeaders.ts` | `rust/httpworkspaceheaders-rs` | `http` (100% native `http run` via `ureq 3`, SSRF guard with DNS pinning, manual redirects, `gzip`/`deflate`/`br` preserving wire headers, captures, assertions, secret scrubbing, batch exit-code precedence) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_HTTPWORKSPACEHEADERS=original`); zero fallback; 24/24 live differential HTTP cases matched |
| `src/shared/utilities/urlComponent.ts` | `rust/urlcomponent-rs` | `utility` (all 24 adapters + `line-sort numeric=true` + arg/option validation; `cron-phrase` backed by `cronphrase-rs`) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_URLCOMPONENT=original`); zero fallback |
| `src/shared/reproPolicy.ts` | `rust/repropolicy-rs` | `repro` (100% native `pack`, `review`, `run` with envelope/receipt/verdict, secret detection, `0700` `O_EXCL` staging, and macOS Seatbelt `sandbox-exec`) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_REPROPOLICY=original`); zero fallback; 30/30 live differential repro cases matched |
| `src/shared/sensitiveQueryParam.ts` | `rust/sensitivequeryparam-rs` | `project` (`check` full HTTP schema diagnostics, degraded-block reporting, HTTP & multi-engine SQL secret-literal detection) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_SENSITIVEQUERYPARAM=original`); zero fallback |
| `src/shared/envVarScopes.ts` | `rust/envvarscopes-rs` | `run` (100% native multi-language runner across `js`/`ts`/`py`/`go`/`rs`/`rb`/`lua` + project roots `package.json`/`go.mod`/`Cargo.toml` + `rustedition-rs`/`windowscmdshim-rs`) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_ENVVARSCOPES=original`); zero fallback; 416/416 (0.0% fallback) |

## Next Before `app lift`

- **Obligations scope & user decisions**: `rust-anything obligations . --check` currently reports **530** blockers (524 obligations without a recorded case — including non-CLI repo exports because `obligations-source.toml` still needs scope narrowing to the CLI surface — plus 6 unattested families). Per `whole-app.md` Rules 1–2, waiving, attesting, or binding obligations requires explicit user approval item by item.
- **Remaining native coverage before `app lift`**:
  - None: all 8 top-level CLI commands (`lingua`, `list`, `completion`, `utility`, `project`, `run`, `capsule`, `http`, `repro`) are 100% native in pure Rust with zero Node fallback.
  - Final lift phase: record expanded black-box CLI fixtures covering Blocks A–D, narrow `obligations-source.toml` to CLI scope, review obligations with user approval, and run `rust-anything app lift .`.

## Out of Scope for Track 1A

- Electron main/preload/renderer (`src/main/`, `src/preload/`, `src/renderer/`), `website/`, `license-server/`, `update-server/`.
- Running `rust-anything enable` on TS sources (all Track 1A units use `--end-state scaffold`).
