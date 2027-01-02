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
  failure, and plain-HTTP libSQL restricted to private/local hosts. Stop and
  the timeout close the request's connection. ClickHouse rows are paged as they
  arrive; the other three send an answer whole, up to 64 MiB.
- Socket database engines — PostgreSQL (`postgres`), MySQL / MariaDB
  (`mysql`), and SQL Server (`sqlserver`) — execute natively over DNS-pinned
  wire-protocol clients (`sql_postgres.rs`, `sql_mysql.rs`, `sql_mssql.rs`)
  over one shared socket, session and stop layer (`sql_socket.rs`)
  sharing `PinnedTls` (`rustls`) across all five SSL modes (`disable`, `prefer`
  with plain fallback when the server declines encryption, `require`,
  `verify-ca`, `verify-full`, plus custom CA and mTLS client PEMs, including IP
  SAN identity verification), persistent sessions per connection, execution
  (`sql-db:execute`/`sql-db:fetch`/`sql-db:cancel`, streaming rows on
  PostgreSQL, MySQL, and SQL Server), write estimates (`sql-db:estimate`,
  comparing editor `nameContext` before returning a row estimate), full catalog
  introspection (`sql-db:introspect`), and transactional row edits
  (`sql-db:apply-edits`) with lock/statement timeouts and optimistic conflict
  detection; idle pooled sockets are probed before reuse and reconnected when
  closed by the server. The timeout covers a statement up to its first page, as
  in the Electron app, and Stop covers the later pages too. Both keep the
  session, with its transaction and temporary tables. When the server needs more
  than five seconds to end a stopped statement, such as to undo a large write,
  the run is answered then, and later runs on that connection fail with the
  reason until the server is done. Meanwhile the cancel is sent again, every
  second and then every five, which also tells whether the server is still
  there. The socket closes when the server does not take the cancel, when it
  leaves three in a row without an answer, or after 30 minutes. SQL Server is
  cancelled on the session's own socket, so there a second connection only asks
  whether the server is alive. One that is accepted and then gets no answer
  counts as silence; one that is refused or never gets through does not, because
  a firewall can do that to new connections only. TCP keepalive on the session's
  own socket ends a connection whose host is gone after about three minutes. A
  socket never waits long in one call (`sql_tcp.rs`), because Windows does not
  wake a blocked read when another thread shuts its socket down. The run reports the
  statement's own outcome, or says that it is unknown, also when a procedure or
  a batch was stopped partway outside a transaction. One deadline covers a whole sign-in, for every address and redirect,
  and Stop ends it too. A value that is too large or cannot be decoded fails its
  result with the real reason, and the session and its transaction stay. A write
  that returns rows, also a confirmed one on a read-only connection, is read to
  its end before its first page is shown, up to 64 MiB of rows. A statement that
  needs the session closes an open result that nobody is reading. A session lost
  inside a transaction fails the next statement once instead of running it on a
  new session:
  - PostgreSQL v3.0: Cleartext/MD5/SCRAM-SHA-256 auth, server-side portal
    streaming (rows are shown as they arrive, and the size of a batch follows
    the weight of its rows; a result closed inside a batch lets it end,
    for up to 30 minutes while the next statement waits, because a cancel would
    undo the user's transaction or what a function wrote; only a read-only
    connection cancels it), out-of-band `CancelRequest` (encrypted when its
    session is),
    `EXPLAIN (FORMAT JSON)`, and shared `pg_catalog` introspection.
  - MySQL / MariaDB Protocol 10: `mysql_native_password`,
    `caching_sha2_password`, `sha256_password` (TLS only), and
    `mysql_clear_password` auth, streaming text rows (`KILL QUERY`, sent to the
    address of the session, or through an SSH tunnel only to a server with the
    same identity, and a drain on early close), many `KILL QUERY` in a
    row for a procedure that outlives the first one, because `SLEEP` swallows
    it, `CALL` with its first result set,
    `EXPLAIN` estimates, `information_schema` introspection, and server-side
    prepared statements in `STRICT_ALL_TABLES` mode for row edits.
  - SQL Server TDS 7.4: TDS-wrapped `PRELOGIN` TLS handshake, `LOGIN7` auth
    (including `ENVCHANGE` `ROUTING_CHANGE` redirects under `allowPrivateHost`
    policy), the session settings that the Electron driver sends, whatever the
    language of the login, transaction descriptor tracking, incremental
    packet/row streaming
    for `SQL_BATCH`, parameterized `sp_executesql` RPCs, `ATTENTION` cancel
    (answered only once the statement is undone, so a second connection asks
    whether the server is there),
    `varchar` text in the code page of its collation (an unknown one is an
    error), `sql_variant` and CLR columns (as base64),
    `SET SHOWPLAN_ALL` (`EXPLAIN` and write estimates), `sys`/`INFORMATION_SCHEMA`
    introspection, and `@@ROWCOUNT` transactional row edits.

- Native in-memory SSH tunnels (`sql_ssh.rs`, powered by `russh`) wrap
  PostgreSQL, MySQL / MariaDB, SQL Server, and ClickHouse connections over
  multi-hop jump chains (`jumps` up to 3 + bastion) with zero local TCP ports
  exposed. Hop 0 is DNS-pinned and checked against `allowPrivateHost` before
  anything connects, while the bastion resolves the database host. Host keys
  are verified against `~/.ssh/known_hosts` (plain, `[host]:port`, `*`/`?`
  globs, `!` negation, `|1|` HMAC-SHA1 hashed entries, and `@revoked`) plus
  `sql-ssh-host-keys.json` (`0o600`), and a server is asked for the key types
  known for it. `ssh-host-unknown` offers a one-time `sql-db:trust-host-key`
  approval that refuses changed/revoked keys; `ssh-host-changed` offers none.
  Supports password, private key (OpenSSH/PEM with optional passphrase), and
  local SSH agent (`SSH_AUTH_SOCK` / OpenSSH named pipe). A draft may name a
  key inside `~/.ssh` only when the user picked it, `~/.ssh/config` names it
  for the alias, an import listed it for that tunnel, or a saved connection
  uses it. A refused session secret is asked again (`ssh-password-needed`),
  asked secrets move to the Keychain on success, and each saved connection
  reuses one tunnel until `save`, `delete`, or `stop_all`.

- Native embedded DuckDB (`duckdb` v2.0.1 with bundled JSON, Parquet, and ICU
  extensions) powers both Local SQL (`sql_local.rs`, all `sql-local:*`
  channels) and file DuckDB connections (`sql_duckdb.rs`, `engine: "duckdb"`),
  plus cross-source `remote(...)` staging (`sql-db:stage-remote` /
  `sql-db:cancel-stage-remote`):
  - Local SQL (`sql-local:status` reports `available: true` with DuckDB
    version): supports persistent (`lingua-sql.duckdb`) and in-memory engines,
    multi-connection MVCC workers with lazy Arrow chunk streaming (`stream`/
    `next`), immediate `InterruptHandle` cancel, binary file registration/read
    over `__linguaBytes` (`O_NOFOLLOW`, 256 MiB per-file / 1 GiB quota),
    read-only folder mounting with relative path/glob rewriting and symlink/
    protected-folder guards, and `enable_external_access=false` +
    `lock_configuration=true` before any user SQL runs. Registered files and
    spill live in a folder per process (`sql-local/runs/`), because several
    instances can share the data folder; a forced restart leaves a statement
    that ignores cancel to end in the background. Opening the saved database
    again waits a few seconds for it, then fails with `database-busy`: the
    renderer shows the error and the next query tries again, instead of falling
    back to the WASM engine, which would hide the saved tables.
  - File `.duckdb` connections: `sql-db:test`, streaming `sql-db:execute`/
    `fetch`/`cancel`, temporary read-write lifts for confirmed writes on
    read-only connections, `EXPLAIN (FORMAT JSON)` write estimates
    (none while the editor's session holds a transaction, variables, temporary
    objects or another schema, which the estimate could not see),
    `duckdb_*()` catalog introspection, and transactional row edits with
    optimistic conflict detection under `allowed_paths` +
    `enable_external_access=false` + `lock_configuration=true`. Every statement
    runs on its session's own connection; catalog reads, estimates and edits
    use one of their own, so they leave the editor's transaction and open
    result alone. A file is open once, in one access mode. A lift, or a
    connection that needs the other mode, closes the results still open on it
    and is refused while a session holds a transaction, a changed schema, an
    attached database or temporary objects, variables or prepared statements.
    Electron opens the file twice for the other mode, and its lift drops them.
  - Cross-source `remote(...)` staging (`sql-db:stage-remote`): executes
    forced read-only subqueries against any saved/ad-hoc connection (including
    SSH-tunneled servers) and streams NDJSON directly into the Local DuckDB
    staging folder without crossing renderer IPC.

Known gaps against the Electron app:

- DuckDB values of type `TIMETZ`, `BIT`, `BIGNUM` and large `UHUGEINT` keep
  their text only as top-level columns of a query, not inside a list or struct
  or in `RETURNING`, a CTE that writes, or a `PIVOT` without an `IN` list.
- The preview iframe is blocked on Linux, where the WebView does not report
  which frame sent an IPC message.
- The SSH alias lookup reads only the `Host` block that names the alias: no
  `Host *` defaults, `ProxyJump`, or `Keyword=value` lines.

- MySQL `caching_sha2_password` needs TLS for the first sign-in of an account,
  because the RSA password exchange is not implemented. Once the server has
  cached the account, a plain connection works too.
- PostgreSQL arrays, `point` and `circle` show the text that the server sends;
  the Electron app parses them.
- MySQL geometry columns show their bytes as base64; the Electron app parses
  them into coordinates.

Deliberate differences from the Electron app in PostgreSQL, MySQL, and SQL
Server connections:

- SQL Server columns keep their exact type name, and decimals their exact
  digits; the Electron app shows both as a float. A `datetimeoffset` keeps its
  offset instead of being converted to UTC.
- `CALL` shows the first result set only; the Electron app mixes all of them.
- A PostgreSQL `COMMIT` of a transaction that had failed is an error that says it
  was rolled back; the Electron app reports a success.
- A SQL Server write that is stopped just after it ran says that its changes may
  be saved; the Electron app reports it as cancelled. So does, in the three
  engines, a procedure or a batch that was stopped partway outside a
  transaction: what its earlier statements changed stays in both apps.
- `COPY` from or to the client ends with an answer; the Electron app waits for
  one that never comes.

Deliberate differences from the Electron app in SQLite connections:

- A row edit first closes the connection's own open read result, because its
  read lock can make the edit fail with `database is locked`. Paging that result
  afterwards reports it as closed, also for a copy to a local table that was
  reading it. Rows returned by a write stay open. So do forced read-only reads,
  such as `remote(...)` staging, and the edit still fails if one holds its lock
  for longer than the 10 s an edit waits. Inside a transaction the user opened,
  nothing is closed, and the edit gives up within a few seconds when that
  transaction holds a lock.
- `affectedRows` is 0 for anything but `INSERT`, `UPDATE`, `DELETE` and
  `REPLACE`. Electron passes on the count SQLite kept from the previous
  statement.
- Saved connections that fail validation stay in the file when another one is
  saved, imported or deleted, so an entry this build cannot read is not erased.
  They are never listed or run, and one that repeats the id of a listed
  connection goes at the next write. Their fields are kept except plaintext
  `password`, `sshPassword` and `passphrase`; integers beyond 64 bits lose
  precision. Valid entries are still rebuilt from the fields this build knows.

## Before a promotion decision

A later ADR can consider promotion only when:

- hosted CI builds, lints and tests the shell on macOS, Windows and Linux; and
- every gap listed above is closed, or that ADR accepts it by name.

## Consequences

- Changes to `rust/desktop` cannot justify a regression in Electron.
- A change to the shared desktop bridge must keep both shells working.
- The experiment can be removed without affecting users.
