# Rust Migration Map (Track 1A — Lingua CLI & Shared Leaves)

- **Goal**: Migrate `src/cli` and its pure `src/shared` dependency chain to a standalone Rust binary (`rust/app`) via Strangler Fig, keeping 100% black-box CLI replay parity (`rust/app-cases/`) and `FSL-1.1-MIT` compliance.
- **Decisions**: See [`DECISIONS.md`](./DECISIONS.md) (ADR-001 through ADR-005).
- **Glossary**: See [`GLOSSARY.md`](./GLOSSARY.md).
- **Generated state**: See [`PORT_MAP.md`](./PORT_MAP.md) (`rust-anything map --write`).

## Front Door & Black-Box Fixtures

| Surface | Path | State | Evidence |
| --- | --- | --- | --- |
| CLI black-box fixtures | `rust/app-cases/` (`rust/cli-inputs.jsonl`) | done | 416/416 passed (`--sandbox --stderr exact`) |
| CLI Rust front-door | `rust/app/` | active | 416/416 passed (**96.2% fallback**, 16/416 cases answered natively in Rust) |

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

## CLI Units & Wired Commands

| Unit | Crate | Command | State | Evidence |
| --- | --- | --- | --- | --- |
| `src/cli/helpCatalog.ts` | `rust/helpcatalog-rs` | `lingua` (root) | done | `diff` 1/1 exact; `gate` passed (100% coverage); wired into `rust/app` (`400/416` fallback, 96.2%) |
| `src/cli/completion.ts` | planned | `completion` | open | Needs plain-string adapter or direct Rust port (tuple type `CLI_COMPLETION_SHELLS`) |
| `src/cli/commands/utility.ts` (`list utilities`) | planned | `list` | open | Next standalone command to wire |

## Subsequent Waves (Planned)

- **Wave 1**: `src/shared/runCapsule.ts`, `src/shared/httpWorkspaceSchema.ts`, `src/shared/httpWorkspaceHeaders.ts`, `src/shared/httpWorkspaceQuery.ts`, `src/shared/httpWorkspaceCaptures.ts`
- **Wave 2+**: `src/shared/capsuleVerification.ts`, `src/shared/capsuleRegressionSuite.ts`, `src/shared/reproPolicy.ts`, `src/shared/reproEnvelope.ts`, `src/shared/utilities/*`
- **CLI Commands & Wiring**: Wire `completion`, `list`, `capsule`, `utility`, `project`, `run`, `http`, `repro` into `rust/app` via `rust-anything app wire`, driving fallback rate from 96.2% -> 0%, then `rust-anything app lift`.

## Out of Scope for Track 1A

- Electron main/preload/renderer (`src/main/`, `src/preload/`, `src/renderer/`), `website/`, `license-server/`, `update-server/`.
- Running `rust-anything enable` on TS sources (all Track 1A units use `--end-state scaffold`).
