# Rust Migration Map (Track 1A — Lingua CLI & Shared Leaves)

- **Goal**: Migrate `src/cli` and its pure `src/shared` dependency chain to a standalone Rust binary (`rust/app`) via Strangler Fig, keeping 100% black-box CLI replay parity (`rust/app-cases/`) and `FSL-1.1-MIT` compliance.
- **Decisions**: See [`DECISIONS.md`](./DECISIONS.md) (ADR-001 through ADR-005).
- **Glossary**: See [`GLOSSARY.md`](./GLOSSARY.md).
- **Generated state**: See [`PORT_MAP.md`](./PORT_MAP.md) (`rust-anything map --write`).

## Front Door & Black-Box Fixtures

| Surface | Path | State | Evidence |
| --- | --- | --- | --- |
| CLI black-box fixtures | `rust/app-cases/` (`rust/cli-inputs.jsonl`) | done | 416/416 passed (`--sandbox --stderr exact`) |
| CLI Rust front-door | `rust/app/` | active | 416/416 passed (**30.8% fallback**, 288/416 cases answered natively in Rust) |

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
| `src/shared/httpWorkspaceCaptures.ts` | planned | open | Next Wave 2 HTTP workspace unit |

## CLI Units & Wired Commands

| Unit | Crate | Command(s) | State | Evidence |
| --- | --- | --- | --- | --- |
| `src/cli/helpCatalog.ts` | `rust/helpcatalog-rs` | `lingua`, `list`, `completion` | done | `diff` 1/1 exact; `gate` passed; wired into `rust/app` (`RUST_ANYTHING_UNIT_HELPCATALOG=original`) |
| `src/shared/runCapsule.ts` | `rust/runcapsule-rs` | `capsule` (`validate` + arg validation) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_RUNCAPSULE=original`) |
| `src/shared/httpWorkspaceHeaders.ts` | `rust/httpworkspaceheaders-rs` | `http` (arg validation + `--env` preflight) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_HTTPWORKSPACEHEADERS=original`) |
| `src/shared/utilities/urlComponent.ts` | `rust/urlcomponent-rs` | `utility` (15 pure adapters + arg/option validation) | done | Wired into `rust/app` (`RUST_ANYTHING_UNIT_URLCOMPONENT=original`); fallback rate **30.8%** (`128/416`) |

## Subsequent Waves (Planned)

- **Wave 2+**: `src/shared/httpWorkspaceCaptures.ts`, `src/shared/httpWorkspaceAssertions.ts`, `src/shared/capsuleRegressionSuite.ts`, `src/shared/reproPolicy.ts`, `src/shared/reproEnvelope.ts`, `src/shared/utilities/{loremIpsum,uuid,cronPhrase}.ts`.
- **CLI Commands & Wiring**: Wire `run` (51 cases), `capsule` live (`replay`/`verify`/`verify-suite`, ~37 cases), `repro` (17 cases), `project` (17 cases), `completion install` (~3 cases), and `http` live (~3 cases) into `rust/app`, driving fallback rate from 30.8% -> 0%, then `rust-anything app lift`.

## Out of Scope for Track 1A

- Electron main/preload/renderer (`src/main/`, `src/preload/`, `src/renderer/`), `website/`, `license-server/`, `update-server/`.
- Running `rust-anything enable` on TS sources (all Track 1A units use `--end-state scaffold`).
