# Rust Migration Map (Track 1A — Lingua CLI & Shared Leaves)

- **Goal**: Migrate `src/cli` and its pure `src/shared` dependency chain to a standalone Rust binary (`rust/app`) via Strangler Fig, keeping 100% black-box CLI replay parity (`rust/app-cases/`) and `FSL-1.1-MIT` compliance.
- **Decisions**: See [`DECISIONS.md`](./DECISIONS.md) (ADR-001 through ADR-005).
- **Glossary**: See [`GLOSSARY.md`](./GLOSSARY.md).
- **Generated state**: See [`PORT_MAP.md`](./PORT_MAP.md) (`rust-anything map --write`).

## Front Door & Black-Box Fixtures

| Surface | Path | State | Evidence |
| --- | --- | --- | --- |
| CLI black-box fixtures | `rust/app-cases/` (`rust/cli-inputs.jsonl`) | done | 416/416 passed (`--sandbox --stderr exact`) |
| CLI Rust front-door | `rust/app/` | done | 416/416 passed (100.0% fallback; all 8 top-level commands declared) |

## Wave 0 — Pure `src/shared/` Leaves (CLI-linked)

| Unit | Crate | State | Evidence |
| --- | --- | --- | --- |
| `src/shared/utf8.ts` | `rust/utf8-rs` | done | `diff` 931/931 exact; `gate` passed (350 held-out, 100% coverage) |
| `src/shared/windowsCmdShim.ts` | `rust/windowscmdshim-rs` | done | `diff` 609/609 exact; `gate` passed (227 held-out, 100% coverage) |
| `src/shared/rustEdition.ts` | `rust/rustedition-rs` | done | `diff` 252/252 exact; `gate` passed (95 held-out; 2 tuple-typed helpers kept in TS) |
| `src/shared/redaction.ts` | `rust/redaction-rs` | done | `diff` 678/678 exact; `gate` passed (150 held-out, 100% coverage) |
| `src/shared/httpSensitiveHeaders.ts` | `rust/httpsensitiveheaders-rs` | open | Next wave-0 CLI leaf |
| `src/shared/contentHash.ts` | `rust/contenthash-rs` | open | Next wave-0 CLI leaf (async SHA-256) |
| `src/shared/envVarScopes.ts` | `rust/envvarscopes-rs` | open | Top-priority wave-0 leaf (`analyze` pick #1) |
| `src/shared/networkPolicy.ts` | `rust/networkpolicy-rs` | open | Wave-0 leaf (`analyze` pick #2) |

## Subsequent Waves (Planned)

- **Wave 1**: `src/shared/runCapsule.ts`, `src/shared/httpWorkspaceSchema.ts`, `src/shared/httpWorkspaceHeaders.ts`, `src/shared/httpWorkspaceQuery.ts`, `src/shared/httpWorkspaceCaptures.ts`
- **Wave 2+**: `src/shared/capsuleVerification.ts`, `src/shared/capsuleRegressionSuite.ts`, `src/shared/reproPolicy.ts`, `src/shared/reproEnvelope.ts`, `src/shared/utilities/*`
- **CLI Commands & Wiring**: Wire `list`, `completion`, `capsule`, `utility`, `project`, `run`, `http`, `repro` into `rust/app` via `rust-anything app wire`, driving fallback rate from 100% -> 0%, then `rust-anything app lift`.

## Out of Scope for Track 1A

- Electron main/preload/renderer (`src/main/`, `src/preload/`, `src/renderer/`), `website/`, `license-server/`, `update-server/`.
- Running `rust-anything enable` on TS sources (all Track 1A units use `--end-state scaffold`).
