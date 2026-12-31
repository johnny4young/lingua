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

- Hosted CI (`rust-desktop` on Linux, `windows-path-hardening` on Windows, and
  `desktop-bundles-macos` on macOS dispatch) checks `wry-bridge.js` drift,
  `cargo fmt --check`, `cargo clippy -D warnings`, and `cargo test` for
  `rust/desktop`, in addition to license auditing.
- Live WebView `--smoke-probe` has been verified on macOS (including the native
  macOS Edit/File/Window menu bar via `muda`); interactive GUI parity on Windows
  and Linux still needs manual confirmation.
- Baseline local macOS (`arm64`) measurement via `pnpm run bench:desktop:rust --runs=3`:
  - Host binary vs Electron runtime on disk: `8.34 MiB` (`rust/desktop` LTO
    release binary) vs `257.86 MiB` (`node_modules/electron/dist`).
  - Combined shell + `.vite/renderer/main_window` (`155.99 MiB`): `164.34 MiB`
    vs `413.85 MiB`.
  - Cold launch + full live IPC `--smoke-probe` (median of 3): `2403.3 ms`;
    host-process peak RSS (excluding the separate OS-managed WKWebView
    WebContent XPC process): `105.52 MiB`.
- Project test runs parse per-test structured cases (`cases` / `casesTruncated`)
  for Cargo, Go (`go test -json`), pytest (`junit_family=xunit1`), Vitest, and
  Jest with project-root path containment and assertion `expected`/`received`
  extraction. In a Cargo workspace, `cargo metadata` maps each test binary to
  its member, so file and single-test runs reach only that package and target.
  When the members cannot be read, those runs are refused and full runs still work.
- Regex replace preview and apply use `fancy-regex` with a 2-second budget per
  file, supporting lookaround and backreferences and reporting `regexTimedOut`
  / `regex-timeout` when a search exceeds it.
- Native confirmation dialogs (delete, unsaved app/tab close, profile replace,
  recovery reset, and silent-page close) localize titles, messages, details, and
  button labels in English and Latin American Spanish (`es`). On Windows the
  labels need comctl32 version 6, which `build.rs` requests by embedding
  `windows.manifest` in MSVC builds; a GNU build does not start without it.
- Secrets (`secrets:*` for `ai.*` and `http-env.*`, plus main-only `db.*` SQL
  credentials) persist in the OS credential store via `keyring` (macOS Keychain,
  Windows Credential Manager, Linux Secret Service over D-Bus) keyed by a
  per-profile service hash, with an ID-only `0o600` index (`secrets/index.json`)
  so `list` and presence checks never trigger OS keychain prompts. On Windows a
  value over the 2560-byte credential limit is split over several credentials.
  Automated tests, `--smoke-probe`, Linux sessions without D-Bus or a working
  Secret Service provider, and `LINGUA_SECRET_STORE=session` keep new secrets in
  session-only memory. A session cannot delete a secret stored earlier in the
  OS keychain and reports that failure. A damaged index blocks secret writes
  instead of being replaced.
- Interactive debugging covers Python (embedded `bdb` driver), plus Go (`dlv
  dap` over loopback TCP) and Rust (`rustc -g` + `lldb-dap` over stdin/stdout)
  through a shared bounded DAP client and session lifecycle (breakpoints,
  step-over/into/out/continue, locals, call stack, watches, bounded output
  draining, and macOS attach permission classification).
- SQLite connections execute natively via bundled `rusqlite` (`sql-db:test`,
  streaming `sql-db:execute`/`sql-db:fetch`/`sql-db:cancel`/`sql-db:close-run`
  with timeout/cancel interruption and `ATTACH` authorizer denial, in one session
  per connection so transactions and temporary tables last between runs, full
  catalog `sql-db:introspect`, transactional `sql-db:apply-edits` with optimistic
  concurrency checks, and read-only/prod/confirm-write guards). Connection
  imports (`sql-db:import-env` inside approved project roots and
  `sql-db:import-file` for Lingua JSON, DBeaver, DataGrip, and XML/binary
  TablePlus plists) strip all passwords before returning drafts.
- HTTP-based remote SQL connections — Cloudflare D1, Turso/libSQL (Hrana
  `/v2/pipeline`), Neon (`/sql`), and ClickHouse (HTTP/HTTPS with `prefer`
  plain-HTTP fallback and `KILL QUERY` cancel) — execute natively over a
  DNS-pinned `ureq`/`rustls` transport (`sql-db:test`, paged `sql-db:execute`/
  `sql-db:fetch`/`sql-db:cancel`, `sql-db:introspect`, Neon/ClickHouse
  `sql-db:estimate`, and libSQL/Neon transactional `sql-db:apply-edits`), with
  Keychain/session credential lookup, `password-needed` recovery on auth
  failure, and plain-HTTP libSQL restricted to private/local hosts.

Known gaps against the Electron app:

- The preview iframe is blocked on Linux, where the WebView does not report
  which frame sent an IPC message.
- Local SQL has no native DuckDB engine. `sql-local:status` reports it as
  unavailable, so the renderer uses DuckDB-WASM, and folder mounts are metadata
  only.
- Socket database engines (PostgreSQL, MySQL, SQL Server), SSH tunnels, and
  file DuckDB connections can be saved, imported, exported, and tested via
  DNS/TCP or file-existence checks only (not SSH), with OS Keychain credential
  persistence; none of them have native query, introspection, write-estimate,
  row-edit, or SSH tunnel engines wired yet. Cross-source `remote(...)` staging
  (`sql-db:stage-remote`) is not yet wired for any connection.

## Before a promotion decision

A later ADR can consider promotion only when:

- hosted CI builds, lints and tests the shell on macOS, Windows and Linux; and
- every gap listed above is closed, or that ADR accepts it by name.

## Consequences

- Changes to `rust/desktop` cannot justify a regression in Electron.
- A change to the shared desktop bridge must keep both shells working.
- The experiment can be removed without affecting users.
