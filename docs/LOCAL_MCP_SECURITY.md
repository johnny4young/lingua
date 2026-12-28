# Local MCP security model

Lingua can expose the currently approved desktop project to local MCP clients.
This document defines the security boundary for the base read-only server and
for the opt-in per-call confirmed execution tools.

## Product contract

The server is:

- **desktop-only** and absent from the web adapter;
- **off by default** and started only after an explicit acknowledgement in
  Settings;
- bound to `127.0.0.1` on an ephemeral port, never to a LAN interface;
- authenticated with a cryptographically random, session-only bearer token;
- bound to exactly one live project `rootId` capability and one Electron
  renderer owner;
- **read-only by default**: unless the user explicitly enables an opt-in
  per-capability checkbox before starting, only the four read-only project
  inspection tools are registered;
- **per-call confirmed for opt-in tools**: `lingua_verify_capsule` and
  `lingua_run_sql_readonly` are off by default, reset to off on Stop, and
  require explicit one-shot in-app approval on every single invocation;
- **never host-process execution**: no shell, CLI, Node/Deno/Bun, Go, Rust, or
  host Python subprocess is ever spawned through MCP;
- stopped when the project capability is revoked, the renderer is destroyed,
  the user presses Stop, a replacement server starts, or the app quits. Stopping
  immediately cancels pending approvals, active SQL queries, and in-flight
  renderer sandboxes.

Stopping and restarting the server rotates both its port and token. Neither is
persisted, logged, included in telemetry, or copied without a user action.

## Threat model

| Threat                                                    | Boundary or mitigation                                                                                                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote host reaches the server                            | Listen only on `127.0.0.1`; never accept a configurable bind address.                                                                                                                                                     |
| Malicious website targets localhost through DNS rebinding | Validate `Host` and every present `Origin` header against loopback names before authentication or protocol parsing.                                                                                                       |
| Untrusted local process probes the endpoint               | Require a 256-bit bearer token and compare it in constant time. Return the same unauthorized response for missing and incorrect tokens.                                                                                   |
| Client escapes the selected project                       | Resolve every tool path through the existing `rootId` capability chokepoint, including symlink containment checks, on every call.                                                                                         |
| Client reads common secret files                          | Refuse known secret-bearing names and private-key extensions even inside the project. The consent copy still states that source code itself may contain secrets.                                                          |
| Oversized or binary input exhausts memory                 | Bound HTTP bodies, request concurrency, path/query lengths, tree entries, search matches, file sizes, SQL rows/bytes, and returned bytes. Refuse binary reads.                                                            |
| MCP client runs code or SQL without consent               | Opt-in tools are disabled by default and omitted from `tools/list`. When opted in, each call requires a one-shot in-app confirmation modal (Deny focused by default, Escape/backdrop = Deny, 35s approval timeout, 55s overall watchdog). |
| Concurrent dialog flooding or approval reuse              | Serialize privileged calls to one active call at a time (`busy` structured denial for concurrent requests). Approvals are one-shot, bound to `requestId` and `ownerId`, and never transfer to subsequent calls.            |
| File changes on disk between approval and execution       | `lingua_verify_capsule` reads and pins the exact UTF-8 source bytes before displaying the confirmation modal and dispatches those pinned bytes directly to the isolated renderer worker.                                  |
| Capsule sandbox escapes to network or host OS             | `lingua_verify_capsule` only runs JS/TS (`web-worker`) and Python (`pyodide`) in dedicated renderer workers with `blockNetwork: true`, no `tabId`, zero store mutations, and fails closed on unknown or host-native runtimes. |
| SQL tool writes data or probes host files via DuckDB/SQLite | Reject generic writes, DDL, multi-statement SQL, locking reads, executable comments, and `remote(...)` before approval. For saved connections, defer catalog lookup and engine-specific checks until after approval so unapproved callers cannot enumerate saved connection names or infer engine dialects. On DuckDB, block `duckdb_*`, `pragma_*`, `pg_settings`, `which_secret`, `query`, `query_table`, `current_setting`, and `getenv`, and refuse Local DuckDB whenever any folder is mounted. On SQLite-family engines, block `pragma_*` introspection identifiers. |
| SQL credentials, paths, or rows leak across boundaries    | Saved credentials, DSNs, and SSH secrets never leave main. Remote rows never cross renderer IPC. DuckDB and SQLite-family results surgically scrub known local path prefixes including temp directories (`redacted: true`) while preserving valid query paths like `/api/users`. |
| Server-side SQL functions cause side effects              | Main enforces read-only sessions (`#mcp` isolated from `#xro` and editor cursors) and SQL guards, and the approval dialog explicitly warns that server-side functions with side effects remain governed by the database role's privileges. |
| Stale token or in-flight work survives a lifecycle change | Keep runtime and token in main memory. `stopActiveServer` cancels all pending approvals, SQL runs, and renderer sandboxes before closing the HTTP server on root revoke, renderer destruction, replacement, user stop, or app quit. |
| Compromised renderer silently broadens authority          | Main validates the explicit acknowledgement flag, per-capability booleans, known `rootId`, `ownerId`, and live server identity both before and after approval. Tool definitions are fixed in main.                        |

## Protocol surface

Lingua uses the official TypeScript SDK and one Streamable HTTP endpoint at
`/mcp`. The entry supports the current stateless protocol and the SDK's
stateless compatibility path for 2025-era clients. No legacy HTTP+SSE endpoint
is added.

### Base read-only tools (always registered when started)

| Tool                    | Purpose                                                   | Annotations (`readOnly` / `destructive` / `idempotent` / `openWorld`) | Limits                                                                                                  |
| ----------------------- | --------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `lingua_project_info`   | Describe the approved project and active MCP capabilities. | `true` / `false` / `true` / `false`                                   | No absolute path or capability token is returned.                                                       |
| `lingua_list_files`     | List visible files and directories below a relative path. | `true` / `false` / `true` / `false`                                   | Bounded depth and entry count; hidden build/vendor directories and secret-bearing paths are omitted.    |
| `lingua_read_file`      | Read a UTF-8 text slice from one relative file.           | `true` / `false` / `true` / `false`                                   | Bounded offset and byte count; binary and secret-bearing files are refused.                             |
| `lingua_search_project` | Literal text search below a relative path.                | `true` / `false` / `true` / `false`                                   | Bounded query, files, file size, matches per file, and total results; secret-bearing paths are omitted. |

### Opt-in confirmed tools (default off; per-capability opt-in + per-call approval)

| Tool                      | Purpose                                                                     | Annotations (`readOnly` / `destructive` / `idempotent` / `openWorld`) | Limits & boundary                                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `lingua_verify_capsule`   | Re-run a JS/TS/Python run capsule (or `targetPath`) in an isolated sandbox. | `true` / `false` / `false` / `false`                                  | WASM/Worker only (`web-worker`, `pyodide`), `blockNetwork: true`, no `input.args`, pinned pre-approval bytes, `timeoutMs` 1s–30s (default 15s). |
| `lingua_run_sql_readonly` | Run one read-only `SELECT`/`WITH` query on a saved connection or Local DuckDB. | `true` / `false` / `false` / `true`                                   | Single read-only statement (<= 64 KiB), `maxRows` 1–1,000 (default 100), 512 KiB payload cap, `timeoutMs` 0.5s–30s (default 10s), unmounted Local DuckDB only. |

### Per-call confirmation, timeouts, and structured denials

- Privileged calls are serialized to **one active call at a time**. A concurrent
  privileged call receives an immediate structured `busy` denial.
- Main enforces one overall watchdog deadline (**55 s** by default, staying
  under the MCP SDK client's 60 s default timeout, extended only when a caller
  explicitly requests a higher `timeoutMs`; runs exceeding 60 s require a higher
  client timeout), covering approval (35 s default), Pyodide boot, and execution.
- Every denial (`user-denied`, `approval-timeout`, `cancelled`,
  `capability-disabled`, `busy`) returns `isError: true` with structured payload
  `{ ok: false, denied: true, reason, tool, message }`.
- Tool failures return stable, non-sensitive messages. They never include an
  absolute path, bearer token, `rootId`, database credentials, DSNs, raw
  exception stacks, or file contents outside a successful bounded result.

## Permission-promotion rule

Any further tool promotion (such as writes, host-process execution, or mounted
folder SQL scans) requires a separate reviewed change that satisfies all six
requirements:

1. a user-visible per-capability permission rather than one broad toggle;
2. a main-process policy and request-time authorization check;
3. accurate MCP annotations matching real behavior;
4. revocation and in-flight cancellation semantics;
5. focused abuse tests plus packaged desktop validation;
6. updated consent copy and this threat model.

Being on loopback or possessing the read token is not sufficient authorization
for any privileged capability.

## Validation requirements

The release gate for this surface includes:

- direct tests for authentication, Host/Origin rejection, request limits, path
  traversal, symlink escape, secret-file denial, tool bounds, and lifecycle;
- direct abuse and lifecycle tests for opt-in tools: default-off omission,
  per-call confirmation, single-flight `busy`, one-shot consumption, watchdog
  slot release, TOCTOU pinned bytes, WASM-only enforcement, read-only SQL and
  DuckDB introspection blocking, surgical path redaction, mounted-folder
  refusal, and `#mcp` session isolation and disconnect cleanup;
- a real SDK client journey that lists and calls the tools against a temporary
  approved project;
- typed IPC and preload contract checks;
- English and Spanish Settings and approval-dialog visual verification;
- Electron packaged desktop smoke (`smoke:desktop:local-mcp:packaged`), because
  the web build intentionally has no server;
- package/license/audit gates for the official MCP SDK dependencies.

## Canonical paths and text continuation

Secret-path exclusions apply to both the requested relative path and the
canonical target relative to the canonical approved root. A harmless alias to
`.env` or an excluded directory is refused by read, list, search, and capsule
verification. Explicit paths through ordinary in-root symlinks remain supported,
including a project root selected through a symlink; tree enumeration still
omits symlink entries. Search results are revalidated before returning their
previews. This is a path policy, not a content classifier: hardlinks or secrets
embedded in ordinary source files are not universally detectable. It does not
promise atomic filesystem snapshots against concurrent modification by another
host process.

Read offsets, `bytesRead` and `nextOffset` are byte positions, not JavaScript
string indexes. A chunk never splits a UTF-8 code point, exceeds `maxBytes`, or
silently removes a leading BOM. Follow `nextOffset` until it is null. Starting
inside a code point is an error; a budget too small for the next character
returns an actionable error instead of a non-progressing continuation. Four
bytes can hold any single UTF-8 code point. Invalid/truncated UTF-8 at EOF and
binary NUL bytes remain rejected. File modifications between requests can alter
content; continuation is not a file-version or snapshot guarantee.
