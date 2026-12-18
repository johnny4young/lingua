# Local MCP security model

Lingua can expose the currently approved desktop project to local MCP clients.
This document defines the security boundary for that integration before any
additional tool is added.

## Product contract

The server is:

- **desktop-only** and absent from the web adapter;
- **off by default** and started only after an explicit acknowledgement in
  Settings;
- bound to `127.0.0.1` on an ephemeral port, never to a LAN interface;
- authenticated with a cryptographically random, session-only bearer token;
- bound to exactly one live project `rootId` capability and one Electron
  renderer owner;
- read-only: it cannot write, delete, execute, install, spawn, fetch, or access
  arbitrary host paths;
- stopped when the project capability is revoked, the renderer is destroyed,
  the user presses Stop, a replacement server starts, or the app quits.

Stopping and restarting the server rotates both its port and token. While
running, Desktop writes an atomic user-only (`0600`) ephemeral session
descriptor (`~/.lingua/local-mcp-session.json` or
`LINGUA_LOCAL_MCP_SESSION_FILE`) so the zero-privilege `lingua mcp` stdio
bridge can reconnect automatically across restarts without keeping stale
credentials in AI client configs. Lingua never logs the token or sends it in
telemetry, and stopping, revoking the project, or quitting removes the session
file only when its token still matches. Both **Copy Claude Code command** and **Copy Codex command**
prefix a leading space so shells ignoring space-prefixed lines leave the secret
out of history. Stopping the server revokes every such copy.

## Threat model

| Threat                                                    | Boundary or mitigation                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Remote host reaches the server                            | Listen only on `127.0.0.1`; never accept a configurable bind address.                                                                                                                |
| Malicious website targets localhost through DNS rebinding | Validate `Host` and every present `Origin` header against loopback names before authentication or protocol parsing.                                                                  |
| Untrusted local process probes the endpoint               | Require a 256-bit bearer token and compare it in constant time. Return the same unauthorized response for missing and incorrect tokens.                                              |
| Client escapes the selected project                       | Resolve every tool path through the existing `rootId` capability chokepoint, including symlink containment checks, on every call.                                                    |
| Client reads common secret files                          | Refuse known secret-bearing names and private-key extensions even inside the project. The consent copy still states that source code itself may contain secrets.                     |
| Oversized or binary input exhausts memory                 | Bound HTTP bodies, request concurrency, path/query lengths, tree entries, search matches, file sizes, and returned bytes. Refuse binary reads.                                       |
| MCP client mutates or executes project code               | Register read-only tools only and mark them with read-only, idempotent, closed-world annotations. No shell, runner, network, write, prompt, or elicitation capability is registered. |
| Stale token survives a lifecycle change                   | Keep the runtime and token in main-process memory and stop it on root revoke, renderer destruction, replacement, and app quit.                                                       |
| Compromised renderer silently broadens authority          | Main validates the explicit acknowledgement flag, known `rootId`, owner, and lifecycle. Tool definitions are fixed in main and cannot be supplied by the renderer.                   |

## Protocol surface

Lingua uses the official TypeScript SDK and one Streamable HTTP endpoint at
`/mcp`. The entry supports the current stateless protocol and the SDK's
stateless compatibility path for 2025-era clients. No legacy HTTP+SSE endpoint
is added.

The initial tool set is deliberately small:

| Tool                    | Purpose                                                   | Limits                                                                                                  |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `lingua_project_info`   | Describe the approved project and server posture.         | No absolute path or capability token is returned.                                                       |
| `lingua_list_files`     | List visible files and directories below a relative path. | Bounded depth and entry count; hidden build/vendor directories and secret-bearing paths are omitted.    |
| `lingua_read_file`      | Read a UTF-8 text slice from one relative file.           | Bounded offset and byte count; binary and secret-bearing files are refused.                             |
| `lingua_search_project` | Literal text search below a relative path.                | Bounded query, files, file size, matches per file, and total results; secret-bearing paths are omitted. |

## Workbench context (separate opt-in)

A second checkbox, available only after the read-access acknowledgement, also
shares what the owner window shows. Without it these tools are not registered.

| Tool               | Purpose                                                                                                   | Limits                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `lingua_workbench` | List open tabs with kind, language, project-relative file, unsaved state and how the latest run ended.    | 100 tabs; no absolute path or `rootId`.                                                                          |
| `lingua_read_tab`  | Read one tab: paused debugger frame, recorded `timeline` window, safe SQL/HTTP `workspace` summary, last run (`stale`, diagnostics, stdin/arguments, error, console, inline values), current buffer (`content` / `startLine`–`endLine`) or notebook cells; filterable via `sections`. | 64 KiB buffer, 200 console lines, 300 inline values, 50 diagnostics, 64 debugger locals, 32 call-stack frames, 20 watches, 10 timeline steps (30 vars/step), 8 KiB SQL (local DuckDB only, zero rows), origin+path URLs only (zero headers/bodies), 8 KiB stdin, 32 arguments; secret-bearing files are withheld. |
| `lingua_tests`     | Read project test runner status and assertions (`status`, `framework`, summary counts, failing cases with file/line/expected/received, and bounded output fallback). | Bounded at 200 cases (default 50) and 8 KiB output; checked against `rootId`; cases on sensitive paths are omitted. |

Main asks the owner renderer over a one-shot request id and accepts the answer
only from that same `webContents`, with a 5-second timeout (and immediate
drainage on stop, reload, or revocation) and at most eight pending queries. The
renderer supplies data it already holds; main owns the policy. It drops unknown
fields and enum values, applies every bound above, strips remote database
outputs (`fromConnection`) from notebook cells, masks secret-named debugger
locals and watch expressions via `looksSecretName`, and runs the shared code,
SQL excerpt, and output redactors (`redactSecretsFromExcerpt`,
`redactSecretsFromOutput`) before anything leaves the process over a bounded
prefix window larger than the output cap so tokens near the cut still match (and
scans prior lines before `startLine` so sliced views never expose an open PEM
block). Tool payloads use compact JSON with focus-first key ordering (`debug`,
`run`, `input`, `content`) and include an evidence envelope (`schemaVersion: 1`,
`redaction: { version, count }`, `truncated`, `truncatedFields`, `untrusted`).
`McpServer` initialization instructions explicitly warn clients to treat file
contents, buffers, outputs, and debugger locals as untrusted data rather than
instructions.
Output names the approved root `<project>` and the home folder `~`. A tab whose
file, title, or canonical path matches the secret-path policy returns its
metadata with `withheld: "sensitive-path"` and no `lastRun`. Inactive tabs from
outside the approved project (`File › Open`, `Save As`, or symlink escapes) are
omitted from `lingua_workbench` (reported only as `omittedOutsideProjectCount`),
while an active external tab returns an anonymous `{ active: true, withheld:
"outside-project" }` stub with no title, path, language, or `lastRun`. Neither
withheld category carries text, input, or a run.

| Threat                                                 | Boundary or mitigation                                                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Unsaved buffers or output contain pasted credentials   | Key and token patterns, secret-named assignments, `key=value` pairs and URL passwords are replaced with `<redacted>`; the count is returned. |
| An `.env` or key file is open in an editor tab         | The secret-path policy applies to the tab's untruncated file, title, and canonical path; its text and run are withheld.                     |
| A file from outside the approved project is open       | Main verifies `rootId` and `resolveReadablePath` fail-closed; inactive external tabs are omitted and an active one returns an anonymous stub.|
| Stack frames reveal the user name or folder layout     | The approved root (both raw and canonical), home folder, Windows separators, and `file://` URLs are rewritten to `<project>` and `~`.       |
| A key is printed across several console entries        | Prefix scanning tracks private-key BEGIN/END markers before the 200-line slice; values after secret-named flags are masked via `looksSecretName`.|
| Pathological output stalls the main process            | Linear-time pair and URL redactors scan bounded windows with no quadratic backtracking.                                                      |
| Another window or a forged IPC call answers the query  | Answers are matched by random request id and accepted only from the window that was asked.                                                   |
| A hung renderer stalls the client                      | Queries resolve as unavailable after 5 seconds and drain immediately on stop, reload, or project revocation.                                 |

Redaction is pattern-based. Output can still contain private data that does not
look like a secret, which the consent copy states.

Tool failures return stable, non-sensitive messages. They never include an
absolute path, bearer token, `rootId`, raw exception stack, or file contents
outside a successful bounded read/search result.

## Permission-promotion rule

Read-only access is the maximum authority of this band. A future write,
execution, network, or package-management tool requires a separate reviewed
change that adds all of the following:

1. a user-visible per-capability permission rather than one broad toggle;
2. a main-process policy and request-time authorization check;
3. destructive/open-world MCP annotations that match the real behavior;
4. revocation and in-flight cancellation semantics;
5. focused abuse tests plus packaged desktop validation;
6. updated consent copy and this threat model.

Being on loopback or possessing the read token is not sufficient authorization
for a future privileged capability.

## Validation requirements

The release gate for this surface includes:

- direct tests for authentication, Host/Origin rejection, request limits, path
  traversal, symlink escape, secret-file denial, tool bounds, and lifecycle;
- a real SDK client journey that lists and calls the tools against a temporary
  approved project;
- typed IPC and preload contract checks;
- English and Spanish Settings smoke with both stopped and running states;
- Electron desktop smoke, because the web build intentionally has no server;
- package/license/audit gates for the official MCP SDK dependencies.


## Canonical paths and text continuation

Secret-path exclusions apply to both the requested relative path and the
canonical target relative to the canonical approved root. A harmless alias to
`.env` or an excluded directory is refused by read, list and search. Explicit
paths through ordinary in-root symlinks remain supported, including a project
root selected through a symlink; tree enumeration still omits symlink entries.
Search results are revalidated before returning their previews. This is a path
policy, not a content classifier: hardlinks or secrets embedded in ordinary
source files are not universally detectable. It does not promise atomic
filesystem snapshots against concurrent modification by another host process.

Read offsets, `bytesRead` and `nextOffset` are byte positions, not JavaScript
string indexes. A chunk never splits a UTF-8 code point, exceeds `maxBytes`, or
silently removes a leading BOM. Follow `nextOffset` until it is null. Starting
inside a code point is an error; a budget too small for the next character
returns an actionable error instead of a non-progressing continuation. Four
bytes can hold any single UTF-8 code point. Invalid/truncated UTF-8 at EOF and
binary NUL bytes remain rejected. File modifications between requests can alter
content; continuation is not a file-version or snapshot guarantee.
