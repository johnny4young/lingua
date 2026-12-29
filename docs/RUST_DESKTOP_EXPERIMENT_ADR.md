# ADR — Rust desktop shell experiment

| Status   | Accepted                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| Decision | `rust/desktop` is an opt-in experiment. Electron stays the only shipped desktop app and keeps its behavior. |
| Date     | 2026-12-29                                                                                                  |
| Extends  | `DESKTOP_STACK_ADR.md`, whose decision to stay on Electron remains in force                                 |

## Context

`DESKTOP_STACK_ADR.md` keeps Lingua on Electron and asks for a successor ADR
before any shell migration starts. `rust/desktop` runs the existing renderer in
the system WebView through `tao` and `wry`, with main-process services rewritten
in Rust. This ADR defines what that code is, so that it is not taken for a
migration.

## Decision

- `rust/desktop` stays in the repository as an experiment that a developer
  builds and starts by hand.
- Electron remains the only desktop app that Lingua ships and supports. It is
  the reference for behavior and does not change to suit the Rust shell.
- This is not a migration. Shipping the Rust shell, bundling it with a release
  or making it the default needs another ADR.

## Current state

- Hosted CI (`rust-desktop` on Linux and `windows-path-hardening` on Windows)
  checks `wry-bridge.js` drift, `cargo fmt --check`, `cargo clippy -D warnings`,
  and `cargo test` for `rust/desktop`, in addition to license auditing.
- Live WebView `--smoke-probe` has been verified on macOS; interactive GUI
  parity on Windows and Linux still needs manual confirmation.
- No startup, memory or size comparison with Electron is recorded here, so this
  ADR claims no gain.

Known gaps against the Electron app:

- The preview iframe is blocked on Linux, where the WebView does not report
  which frame sent an IPC message.
- Project test runs return the command output without per-test results.
- The regex replace preview shows no matches, and no error, for patterns with
  lookaround or backreferences.
- The native save and discard buttons and the delete dialog are always in English.
- The macOS Edit menu, and the clipboard shortcuts that depend on it, are
  unconfirmed.
- Go/Rust DAP stepping, native DuckDB local SQL (falls back cleanly to
  DuckDB-WASM via `sql-local:status`; folder mounts are metadata-only), and
  non-SQLite database engines (`.duckdb` files, Postgres, MySQL, SQL Server,
  ClickHouse, Turso/libSQL, Neon, D1), SQL introspection, result streaming,
  write estimation, row edits, remote staging, file import, SSH tunnels, and
  keychain-backed SQL secrets are not yet wired in the Rust shell (SQLite
  read-only CLI execution in `-safe` mode, persisted connection catalog with
  session-only secrets, `.env` import, TCP/file test diagnostics, Python `bdb`
  debugging, dependencies, and native utility pop-out windows are implemented).

## Before a promotion decision

A later ADR can consider promotion only when:

- hosted CI builds, lints and tests the shell on macOS, Windows and Linux; and
- every gap listed above is closed, or that ADR accepts it by name.

## Consequences

- Changes to `rust/desktop` cannot justify a regression in Electron.
- A change to the shared desktop bridge must keep both shells working.
- The experiment can be removed without affecting users.
