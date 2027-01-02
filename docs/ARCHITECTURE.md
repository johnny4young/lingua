# Architecture

How Lingua is put together: the Electron process model and its typed IPC contract, how a project on disk is opened and watched, how code runs and is debugged, and where each workspace (SQL, HTTP, notebooks) draws its trust boundaries. This is an **explanation** document: how each part works, why it was designed that way, and how to extend it safely.

| To learn about | Read |
| --- | --- |
| The layers and the mental model | [At a glance](#at-a-glance), [Core concepts](#core-concepts), [Mental model to keep](#mental-model-to-keep) |
| Opening, watching and editing a project | [Project lifecycle](#project-lifecycle), [IPC file-system bridge](#ipc-file-system-bridge), [Watch-state](#watch-state), [Desktop vs web behavior](#desktop-vs-web-behavior) |
| HTTP requests, utilities and secrets | [HTTP workspace, utilities and secret vault](#http-workspace-utilities-and-secret-vault) |
| Running code | [Browser execution-worker boundaries](#browser-execution-worker-boundaries), [Run output, debugging and recording](#run-output-debugging-and-recording), [Native runs, project tests and cancellation](#native-runs-project-tests-and-cancellation) |
| SQL | [SQL engines and database connections](#sql-engines-and-database-connections) |
| Notebooks | [Notebook lazy-reactivity boundary](#notebook-lazy-reactivity-boundary), [Notebook per-line answers](#notebook-per-line-answers), [Manual notebook document persistence](#manual-notebook-document-persistence) |
| Capsules and run history | [Portable Capsule artifact boundary](#portable-capsule-artifact-boundary), [Run history and status surfaces](#run-history-and-status-surfaces) |
| Stored state and types | [Store persistence and schema versioning](#store-persistence-and-schema-versioning), [Browser permission posture](#browser-permission-posture), [Renderer type boundaries](#renderer-type-boundaries) |
| The desktop shell | [Main-process background recovery](#main-process-background-recovery), [Telemetry responsibility boundaries](#telemetry-responsibility-boundaries), [Read-only Git and project archive trust](#read-only-git-and-project-archive-trust), [Desktop shell and startup](#desktop-shell-and-startup) |
| Importing collections | [Collection import contracts](#collection-import-contracts) |
| Changing this architecture | [How to extend this architecture](#how-to-extend-this-architecture), [What is intentionally not part of this architecture yet](#what-is-intentionally-not-part-of-this-architecture-yet) |

Related reference:

- [`src/renderer/README.md`](../src/renderer/README.md) documents the renderer folder map, state ownership, shared styling rules, and common UI change paths.
- [`CAPABILITY_MATRIX.md`](./CAPABILITY_MATRIX.md) records which execution class (browser WASM, browser interpreter, desktop native, or hybrid) owns each capability and the promotion rules for moving between classes.
- [`BUILD_SYSTEM_ADR.md`](./BUILD_SYSTEM_ADR.md) records the historical desktop build-system decision and its later migration to electron-builder.

## At a glance

Project file access, the oldest and most-travelled path through the app, shows the four layers every feature uses:

1. The **renderer store and hooks** decide what the UI should show.
2. The **preload bridge** exposes a narrow `window.lingua.fs` API.
3. The **main process IPC handlers** perform trusted file-system work.
4. The **native platform** provides dialogs, file reads/writes, and watchers.

```mermaid
flowchart LR
    A["Renderer UI<br/>AppLayout, FileTree, QuickOpen"] --> B["Renderer state<br/>useProjectStore<br/>useProjectWatchSync"]
    B --> C["Preload bridge<br/>window.lingua.fs"]
    C --> D["Main process IPC<br/>fs:* handlers"]
    D --> E["Node + Electron APIs<br/>fs/promises, fs.watch, dialog"]
    E --> D
    D --> C
    C --> B
    B --> A
```

## Core concepts

The current project architecture revolves around four pieces of state in the renderer store:

| State            | Meaning                                          | Why it exists                                                             |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------- |
| `currentProject` | Metadata for the currently opened root directory | Gives the renderer a single active project root                           |
| `recentProjects` | The recent-project list                          | Lets the app reopen known roots quickly without persisting the whole tree |
| `nodes`          | The current in-memory file tree                  | Drives explorer rendering and quick-open traversal                        |
| `watchId`        | The active desktop watcher handle                | Lets the renderer stop the watcher when the active project changes        |

Important design choice:

- `recentProjects` is persisted.
- `currentProject`, `nodes`, and `watchId` are **not** persisted.

Why:

- the tree is runtime state that should be re-derived from disk
- a watcher cannot be serialized meaningfully
- reopening into a stale project root after restart is riskier than starting clean

## Mental model to keep

The easiest way to reason about this architecture is:

- the **renderer** owns user-facing state
- the **preload** owns the safe API surface
- the **main process** owns trusted file access and watcher registration
- the **watcher** is only an invalidation signal
- the **disk** is the final source of truth

If you keep that model, future extensions tend to stay coherent.

## Project lifecycle

### What “project lifecycle” means in this codebase

In Lingua, project lifecycle does **not** mean package management, workspace bootstrapping, or background indexing.

It means this narrower lifecycle:

1. Choose a directory.
2. Load its root entries.
3. Start a watcher for that root.
4. Expand, refresh, and mutate the tree while the project is open.
5. Stop the watcher and clear transient state when the project closes or switches.

The renderer entry point for this is [`useProjectStore`](../src/renderer/stores/projectStore.ts).

The pure tree helpers live in [`projectTree.ts`](../src/renderer/stores/projectTree.ts).

### Open flow

The happy path for opening a project looks like this:

```mermaid
sequenceDiagram
    participant UI as Renderer UI
    participant Store as useProjectStore
    participant Preload as window.lingua.fs
    participant Main as fs IPC handlers
    participant Native as Node/Electron

    UI->>Store: openProject() or createProject()
    Store->>Preload: selectDirectory() if needed
    Preload->>Main: fs:select-directory
    Main->>Native: dialog.showOpenDialog()
    Native-->>Main: chosen directory
    Main-->>Preload: rootId + rootPath
    Preload-->>Store: rootId + rootPath

    Store->>Preload: readdir(rootId, '')
    Preload->>Main: fs:readdir
    Main->>Native: readdir(...)
    Native-->>Main: entries
    Main-->>Preload: filtered/sorted entries
    Preload-->>Store: root nodes

    Store->>Preload: watchStart(rootId, '')
    Preload->>Main: fs:watch-start
    Main->>Native: fs.watch(root, recursive)
    Main-->>Preload: watchId or typed watcher diagnostic
    Preload-->>Store: watchId or null

    Store-->>UI: currentProject + nodes + watchId
```

### What each lifecycle method does

#### `createProject()`

Current behavior:

- opens the native directory picker with Electron's `createDirectory` capability enabled
- receives a main-owned `{ rootId, rootPath }` capability for the picked directory
- activates that root directly instead of re-opening a path string
- renames the visible project label to the chosen directory basename

Important nuance:

- this does **not** scaffold project structure
- it is effectively “pick or create a directory, then open it”

#### `openProject(dirPath?)`

This is the central lifecycle transition.

It does five important things:

1. Mints or re-mints a root capability via `selectDirectory()` or an
   approved `reopenRoot(rootPath)` entry. `reopenRoot` only accepts
   paths main previously recorded from the directory picker.
2. Reads the root directory with `readdir(rootId, '')`.
3. Starts a new watcher with `watchStart(rootId, '')`.
4. Stops and revokes the previous project root only after the new root loads.
5. Replaces `currentProject`, `nodes`, `watchId`, and updates `recentProjects`.

Technical reason for doing all of this in one action:

- it keeps “active root”, “active tree”, and “active watcher” aligned as one atomic state transition
- if watcher registration fails, the project still opens with `watchId = null` while a typed status notice explains that automatic refresh is unavailable

#### `refreshTree()`

`refreshTree()` rebuilds the visible tree from disk while preserving the user's expanded directories.

It works like this:

1. Collect expanded directory paths from the current in-memory tree.
2. Re-read the project root.
3. Recursively reload only the directories that were previously expanded.
4. Replace `nodes` with the rebuilt tree.

Technical reason:

- this gives the renderer a fresh snapshot from disk without collapsing the user's navigation context

`refreshTree()` is the **full walk**, kept for boot (rehydrate with a
persisted project), the manual refresh button, and restart. The
filesystem watcher does **not** call it on every event — see
`applyWatchChanges()` below.

#### `applyWatchChanges(changes)`

`applyWatchChanges()` is the watcher hot path. On a
coalesced burst of `fs:changed` events it refreshes the tree
incrementally instead of re-walking it:

1. Pure file-content `'change'` events are skipped — the tree structure
   is unchanged (the reload-from-disk notice handles open-file content),
   so a formatter touching N files does zero tree work.
2. `'rename'` events (create / delete / move), and `'change'` events on
   a directory, resolve to the containing directory.
3. Only the directories that are **currently loaded** (looked up in O(1)
   via `nodeIndex`) are re-read, preserving each branch's expansion.
4. `updateChildrenAtPath` replaces just that branch, keeping the object
   identity of untouched sibling subtrees so React re-renders O(branch)
   not O(N).

`nodeIndex` is a flat `path -> node` map kept on the store. It is a pure
derivation of `nodes`, rebuilt on every node commit (via the internal
`withNodeIndex` helper) so it can never drift, and is never persisted.

Technical reason:

- a watch burst on a large project (e.g. `git checkout`) no longer
  re-`readdir`s every expanded directory or re-allocates the whole tree;
  the full walk stays available through `refreshTree()` for the paths
  that genuinely need a rebuild.

#### `closeProject()`

This method:

- stops the current watcher if one exists
- revokes the current `rootId` capability in the main process
- clears `currentProject`
- clears `nodes`
- clears `watchId`

Technical reason:

- the watcher must stop before the renderer forgets which project it owns
- otherwise the app risks sending watch events into a UI that no longer considers that root active

### Tree navigation and file operations

The lifecycle continues after open through three categories of store actions:

#### Tree navigation

- `expandDirectory(dirPath)` reads that directory lazily and inserts its children
- `collapseDirectory(dirPath)` only toggles the expanded flag

Why lazy expansion is used:

- large projects do not need a full recursive read on first open
- explorer performance stays proportional to what the user actually opens

#### File creation

- `createFile(parentPath, name)` calls `touch`, then appends a file node locally
- `createDirectory(parentPath, name)` calls `mkdir`, then appends a directory node locally

Both refuse a name already present in the loaded tree with a status notice.
`touch` never truncates: it creates the file exclusively and returns `false`
when an entry already exists, on desktop and web alike. The store appends a
node only when `touch` or `mkdir` reports success, so a failed web write cannot
leave a phantom entry.

Why local mutation is used after successful IPC:

- the user sees the new node immediately
- there is no need to trigger a full tree refresh for a known deterministic change

#### Delete and rename

- `deleteEntry(...)` calls IPC delete, then removes the node if the deletion succeeded
- `renameEntry(...)` calls IPC rename, then updates the node path/name locally

Rename refuses to replace an existing sibling. Desktop allows the target only
when it is the same inode as the source, which keeps case-only renames working
on case-insensitive volumes. Web compares real sibling names case-insensitively,
renames through `FileSystemHandle.move()` when the browser has it, and otherwise
copies a file's bytes before deleting the original. Without `move()`, folder and
case-only renames fail with an explicit error instead of losing data.
Re-confirming the current name is a no-op in the tree.

Why this is not purely watch-driven:

- user-initiated operations already know what changed
- waiting for a watcher round-trip would make the UI feel slower and less predictable

## IPC file-system bridge

### What is used

This project uses Electron's secure preload + IPC model:

- `contextIsolation: true`
- `nodeIntegration: false`
- `sandbox: true`
- `contextBridge.exposeInMainWorld(...)`
- `ipcRenderer.invoke(...)` / `ipcMain.handle(...)`
- `ipcRenderer.on(...)` for push-style change events

The shared `window.lingua` bridge is defined in
[`src/shared/desktopBridge.ts`](../src/shared/desktopBridge.ts). Electron binds
it through [`src/preload/index.ts`](../src/preload/index.ts), while the native
Rust desktop shell bundles [`src/preload/wryBridgeEntry.ts`](../src/preload/wryBridgeEntry.ts)
into `rust/desktop/src/wry-bridge.js` via `scripts/build-rust-desktop-bridge.mjs`.

The handlers are registered from [`src/main/index.ts`](../src/main/index.ts)
through the thin [`src/main/ipc/fileSystem.ts`](../src/main/ipc/fileSystem.ts)
assembly. Focused groups live under [`src/main/ipc/fs/`](../src/main/ipc/fs/):
approvals, core operations, search/replace, bundles, shared capability helpers,
and watcher lifecycle.

### Typed IPC contract (single source of truth)

Every request/response channel — not just the fs ones — is declared once in
[`src/shared/ipcContract.ts`](../src/shared/ipcContract.ts) as
`IpcInvokeContract` (channel → `{ args, result }`), with `IpcPushContract`
and `IpcSendContract` for the fire-and-forget streams. Two thin helpers bind
both ends to that map:

- preload calls go through `typedInvoke` / `typedSend` / `typedOn`
  ([`src/preload/ipcTyped.ts`](../src/preload/ipcTyped.ts)) — no more
  `ipcRenderer.invoke('chan', …) as Promise<X>` casts; the channel name is a
  contract key and the result type is derived.
- main handlers register through `typedHandle` or `validatedHandle`
  ([`src/main/ipc/typedHandle.ts`](../src/main/ipc/typedHandle.ts)). Both bind
  the handler's **return type** to the contract result. `typedHandle` leaves
  wire arguments loose for handlers with an established local parser;
  `validatedHandle` keeps them `unknown` until a channel-specific parser
  returns the exact contract tuple.

Filesystem channels use `validatedHandle` with the parsers in
[`src/main/ipc/fs/fsArgs.ts`](../src/main/ipc/fs/fsArgs.ts). The parser checks
arity, branded capability/watch tokens, path and text byte budgets, strict
search/replace options, booleans and binary bundle input before opening a
dialog, resolving a capability, aborting another search, creating a watcher or
performing disk I/O. A malformed call raises a value-free
`ERR_INVALID_IPC_ARGUMENTS`; ordinary in-contract failures keep their existing
typed result shapes. The 16 MiB desktop text-write ceiling intentionally reuses
the existing per-file project-bundle budget instead of adding an unrelated
limit.

The real main/preload regression is `pnpm run smoke:desktop:fs-ipc` after
`pnpm run build:desktop-bundles`; it checks both rejection before effects and
valid filesystem/watch recovery.

The payoff: a renamed channel or a payload whose shape drifts between main
and the renderer is now a **compile error**, and
[`tests/shared/ipcContract.test.ts`](../tests/shared/ipcContract.test.ts)
fails if a handler is registered for a channel absent from the contract (or
vice versa).

Expected operational failures at this boundary use the shared
[`Result<T, E>`](../src/shared/result.ts) contract: success payloads live under
`data`; failures carry a stable `reason` plus an optional user-safe `message`.
Profile/recovery confirmations, every license mutation, and Rust/Go LSP
requests follow this shape. The trial, education and recovery channels instead
return the flow unions from `src/shared/licenseServerTypes.ts`, the same shape
the web `fetch` path returns, so the Settings forms read one result on both
surfaces. Renderer surfaces unwrap the union once in their
domain adapter and degrade or resync deliberately. Throws remain reserved for
capability-sandbox violations and unexpected transport/runtime failures.

One documented exception stays on raw `ipcMain.handle`: the generic LSP
registrar (it builds channel names dynamically, so it cannot pass a literal
contract key). It is still covered by the contract + drift test by name.
The `license:*` handlers were a second exception while main's 6-tier license
types drifted from the renderer-facing 4-tier ambient types; that drift has
since been reconciled — both sides share the 6-tier `LicenseTier` union in
`src/shared/license.ts` — and the handlers now register through
`typedHandle` (`src/main/ipc/license.ts`).

### Why IPC is used here

The renderer intentionally does **not** touch Node's file system directly.

Technical reasons:

- the renderer stays closer to a browser execution model
- the file system becomes a single trust boundary in the main process
- path validation and destructive-operation safeguards live in one place
- desktop and web can share the same `LinguaAPI['fs']` shape even though the implementations differ

### Request/response operations

Most file operations use `invoke/handle` because they are command-like and need a result:

| Preload method                              | IPC channel           | Main responsibility                                                                |
| ------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------- |
| `selectDirectory()`                         | `fs:select-directory` | open native directory picker and mint a rootId                                     |
| `selectFile()`                              | `fs:select-file`      | open native file picker and mint a single-file rootId                              |
| `reopenRoot(rootPath)`                      | `fs:reopen-root`      | re-mint a rootId for a previously approved directory                               |
| `reopenFile(filePath)`                      | `fs:reopen-file`      | re-mint a single-file rootId for a previously approved file                        |
| `saveDialog(defaultName, defaultDir?)` | `fs:save-dialog` | open the native save dialog and mint a rootId for the chosen file |
| `classifyBlockedPath(absolutePath)` | `fs:classify-blocked-path` | name the protected-folder family of a path, or null, without granting access |
| `revokeRoot(rootId)`                        | `fs:revoke-root`      | release a process-scoped root capability                                           |
| `readdir(rootId, relativePath)`             | `fs:readdir`          | list entries, filter hidden items, sort dirs first                                 |
| `stat(rootId, relativePath)`                | `fs:stat`             | return metadata                                                                    |
| `read(rootId, relativePath)`                | `fs:read`             | safe read inside the approved root                                                 |
| `readBytes(rootId, relativePath)`           | `fs:read-bytes`       | binary-safe read inside the approved root for raw-byte disk hashing and archive/export flows |
| `write(rootId, relativePath, content)`      | `fs:write`            | safe write inside the approved root                                                |
| `writeDocument(rootId, relativePath, content, expectedHash)` | `fs:write-document` | optimistic write that reports a conflict when the file's hash changed |
| `delete(rootId, relativePath, isDirectory?, language?)` | `fs:delete` | guarded delete with a confirmation dialog in the UI language |
| `rename(rootId, oldRelativePath, newName)`  | `fs:rename`           | validated rename inside the same parent                                            |
| `mkdir(rootId, relativePath)`               | `fs:mkdir`            | safe directory creation                                                            |
| `touch(rootId, relativePath)`               | `fs:touch`            | create empty file                                                                  |
| `revealInFinder(rootId, relativePath)` | `fs:reveal-in-finder` | show the entry in the system file manager |
| `exportBundle(rootId, opts?)` | `fs:exportBundle` | pack the project into a bounded archive saved where the user picks |
| `importBundle(zipBytes)` | `fs:importBundle` | validate an archive and unpack it into a folder the user picks |
| `searchInFiles(rootId, relativePath, query, options?)` | `fs:searchInFiles` | bounded project search with native acceleration and a safe fallback |
| `replaceInFiles(rootId, relativePath, query, replacement, options?)` | `fs:replaceInFiles` | preview the matches a project replace would change, without writing |
| `applyReplaceInFile(rootId, relativePath, query, replacement, options?)` | `fs:applyReplaceInFile` | replace in one file with an atomic write |
| `listAllFiles(rootId, relativePath?)` | `fs:listAllFiles` | flat file index of the root for Quick Open and project search |
| `watchStart(rootId, relativePath)`          | `fs:watch-start`      | create native watcher with an opaque watchId, or return a typed watcher diagnostic |
| `watchStop(watchId)`                        | `fs:watch-stop`       | close native watcher                                                               |

`reopenRoot` and `reopenFile` do not authorize arbitrary absolute paths.
Main stores a small approval list for paths that came from native pickers
or from files under an approved project root, then mints a fresh process-local
`rootId` for the reopened path. The approval list makes recent projects and
saved tabs ergonomic; the rootId capability remains the authority for every
later read, write, watcher, search, or bundle operation.

A file approved only because it sits under an approved root must also resolve
there: `fs:reopen-file` compares the file's `realpath` with the root's
`realpath` before minting. Single-file capabilities are rooted at the file's
parent, so without that check a symlinked directory inside the project would
move the grant outside it.

Regex-mode replace (`fs:replaceInFiles` and `fs:applyReplaceInFile`) runs the
user's pattern in a short-lived worker thread. Each file gets a hard deadline;
on expiry main terminates the worker, reports that file as `regexTimedOut` and
stops the scan, or fails the apply with `regex-timeout`. Literal mode escapes
the query and stays on the main thread. `fs:replaceInFiles` reuses the shared
`collectSearchFiles` / `GitIgnoreScope` traversal and `includeGitIgnored`
setting from Project Search, sorts results deterministically by path, and
returns `{ results, filesCapped }` so the overlay warns before confirmation
when `maxFilesScanned` is reached. Applied replacements keep the file's
permission bits.

#### Project text search

Desktop Project Search keeps the capability boundary and path policy in main:
when a bundled ripgrep executable is available, main delegates directory
traversal to ripgrep rooted at the resolved `rootId`, sorted by path so capped
results are stable, with fixed exclusions translated to negative `--glob` rules and `.gitignore`
respected by default (unless the user enables `Include Git-ignored files` in
Settings → Editor). The executable uses literal JSON output; main validates
every reported path against the capability root and hidden/exclusion filters,
and converts UTF-8 byte offsets into the UTF-16 string offsets expected by the
renderer.

ripgrep is an optimization, not a second trust boundary or a required system
dependency. Release builds copy the current platform binary from
`@vscode/ripgrep` into Electron's `resources/ripgrep` directory outside
`app.asar`. On a ripgrep timeout, main returns the matches already streamed
marked with `timedOut: true` instead of repeating the search in JavaScript;
JavaScript fallback is reserved for when ripgrep is absent, fails to start, or
stops before its summary; unreadable paths alone do not trigger it. The fallback
and the web adapter apply the same `.gitignore` rules through
`src/shared/gitIgnoreScope.ts`. Their file limit counts files opened; with
ripgrep it counts files that contain a match. Responses carry `filesCapped` and
`timedOut` flags so the search panel surfaces a `Partial results` notice
whenever the search stops early. A newer search from the same renderer aborts the older native
process. The web adapter keeps its File System Access API implementation behind
the same `window.lingua.fs.searchInFiles(...)` contract.

#### Project test execution

Project tests are an explicit desktop action adjacent to the project
lifecycle, not a background lifecycle phase. Opening a folder never runs code.
The Explorer ⋯ menu or Command Palette opens the Tests dock tab, which asks main
to inspect the already-approved project root for Vitest, Jest, Pytest, Go, and
Cargo markers. A run may carry a scope (one file or one test) and returns
project-relative cases parsed from each runner's own report; see
`docs/PROJECT_TEST_RUNNER_ADR.md` § Amendment.

The trust boundary is deliberately narrower than a generic task runner:

- the renderer sends a branded `rootId`, a closed framework identifier, an
  opaque run id and an optional scope that main validates; it never sends a
  command, executable path, arguments, cwd, or environment;
- main resolves the root capability, re-detects the selected framework
  immediately before every spawn, and owns a fixed argument vector for each
  runner;
- JavaScript runners use their project-local module entrypoint with host Node.js
  resolved by the native Node detector (including GUI-launch fallback locations),
  never the Electron executable or `ELECTRON_RUN_AS_NODE`. The release
  `runAsNode` fuse remains disabled. Missing Node and missing local packages have
  separate recovery states; refresh detection after installing either.
- Python prefers
  `.venv`/`venv`, and host toolchains are accepted only from absolute `PATH`
  entries so a relative entry cannot plant an executable in the project cwd;
- every subprocess runs without a shell, inherits only an audited toolchain
  environment, caps stdout and stderr independently, and receives a
  parent-owned five-minute timeout with process-tree termination;
- only one suite may run per approved root. Stop requests must present the same
  root capability and run id that own the active process;
- renderer destruction aborts its owned run even during asynchronous detection,
  and app shutdown disposes every remaining run;
- stdout and stderr stream over `project-tests:output`, filtered again by run id
  in the renderer, while the final invoke result remains authoritative.

The first local run reuses the persisted native-execution acknowledgement.
That warning is essential: fixed arguments and a filtered environment prevent
command injection and accidental secret inheritance, but a project's tests and
dependencies are still arbitrary unsandboxed code with the user's OS
permissions. The web build omits `window.lingua.projectTests`, so the Tests
tab and its Explorer and Command Palette entry points are hidden there.

#### Project terminal

The integrated terminal is another explicit desktop action, but it is not an
extension of the fixed project-test runner. Selecting the Explorer terminal
action, the Command Palette entry, or the contextual bottom-panel tab starts
the user's real system shell through `node-pty`; xterm renders the byte stream
in the renderer. Opening a project or merely revealing the panel never starts
a process.

The capability and lifecycle contract is:

- the renderer sends only a branded `rootId` plus bounded terminal dimensions;
  it cannot choose an executable, cwd, arguments, or environment;
- main resolves the approved root as the **starting** cwd and selects only an
  absolute host-configured or OS fallback shell, never a project-relative
  executable;
- the shell receives an allow-listed environment with terminal metadata, not
  inherited API tokens or Node injection flags;
- each session belongs to the initiating `WebContents`; input, resize, and stop
  requests must present that session id from the same owner;
- main caps sessions per owner (counting starts still in flight) and request
  sizes, then stops sessions when the root capability is revoked, the renderer
  is destroyed, reloaded or crashes, or the app quits;
- the renderer retains a bounded transcript so output survives panel hiding and
  a natural shell exit without making terminal history persistent on disk;
- main coalesces PTY output into one IPC message per 8 ms or 32 KiB and pauses
  the PTY once 256 KiB are unacknowledged; the renderer acknowledges what xterm
  has parsed (or dropped, unparsed, when xterm is disposed), or acknowledges at
  once while no terminal is mounted; replayed scrollback is never acknowledged
  twice. Main resumes at 64 KiB, before any stop, and once the shell exits, so
  its last output is read before node-pty closes the PTY. XON/XOFF stay with
  the shell's tty;
- links (plain URLs and OSC 8) open only on `Cmd/Ctrl+click` through
  `app:open-external`, which accepts credential-free http(s) URLs, and hovering
  an OSC 8 link shows its real target; OSC 52 is write-only, capped at 1 MiB,
  accepted only while the terminal has focus and stripped of control
  characters, so output can neither read the clipboard nor plant a paste that
  escapes bracketed paste.

This boundary controls ownership and accidental secret inheritance; it does
not sandbox shell commands. A shell that starts under the approved project can
`cd` elsewhere and access anything available to the user's OS account. The
first start therefore reuses the native-execution acknowledgement with
terminal-specific copy. The web adapter deliberately exposes no
`window.lingua.projectTerminal` member, so web UI does not advertise a host
shell it cannot provide.

#### Local MCP server

The local MCP endpoint is a desktop-only integration that starts only after a
user approves read-only access for the currently opened project. Main binds an
ephemeral port on `127.0.0.1`, requires a random session bearer token, validates
Host and Origin before protocol dispatch, and caps request size and concurrency.
Each tool resolves the branded root capability again and applies bounded text
listing, reading, or literal search; secret-like paths, symlinks, binary files,
writes, process execution, and outbound network access are excluded.

Only the initiating renderer receives the token. The server is replaced on a
new start and stops when the user requests it, its renderer disappears, the
root capability is revoked, or the app quits. State and credentials remain
session-only. The complete threat model and promotion rules live in
[`LOCAL_MCP_SECURITY.md`](./LOCAL_MCP_SECURITY.md).

#### Project bundles

Project bundle export is binary-safe on both filesystem backends. Desktop reads
raw bytes through main; web reads `File.arrayBuffer()` through the FSA adapter.
Both collectors use the shared archive budget and fail the whole export when a
file is unreadable, a file or project is oversized, or the file-count cap or the
limit of 32 nested folders is crossed. Silent omission is not allowed because it
would turn a successful backup-looking artifact into data loss. For the same
reason a project file named `lingua-bundle.json` in the root, the name of the
manifest, fails the export as `reserved-name` in every app. Any case variant
does too, because the import compares names without case.

Import validates the compressed-byte cap before decoding, rejects unsafe or
duplicate paths (compared case-insensitively, because macOS and Windows volumes
would merge them), and feeds each entry to `fflate` in bounded chunks. Honest
ZIP headers are rejected before their entry is inflated; actual inflated bytes
are also counted per entry and across the archive so a forged `originalSize`
cannot bypass the 16 MiB per-file or 200 MiB aggregate ceilings. An entry below
more than 32 folders refuses the archive as `too-large`, because writing checks
every folder above each file. Main repeats the same validation before writing
regular files into a user-chosen empty directory.

The volume decides which names are the same: APFS merges `straße.txt` with
`strasse.txt`, and case-insensitive volumes merge `LICENSE` with
`license/index.ts`, which is a valid project elsewhere. Electron and the Rust
shell therefore create every file exclusively. A collision or any other error
fails the import as `write-failed` and removes what this import created. Another
program can change the folder meanwhile, so each write and each removal first
checks that every folder up to the root is still the same one (device and inode,
or file index on Windows), without following links, and that a file to remove is
the one that was created. When in doubt it stays. A process that keeps swapping
folders can still win between a check and the next call, which both take a path:
a failed import can then delete files elsewhere that have the same names. OS
metadata that the folder already had, such as `.DS_Store`, is kept, and the
bundle's copy of it is not written.

The central directory decides which entries exist and where their data starts
and ends, in the preview and the Electron import (`src/shared/zipDirectory.ts`)
and in the Rust desktop shell (`rust/desktop/src/zip_directory.rs`), which are
the same algorithm. Both use the last end record that leads to a directory, and
refuse the whole archive as `malformed-zip` when a local header disagrees with
it on a name, method, size or checksum, when it does not list a local header,
when a file name repeats or is also a folder with the same case, when entries
overlap, when the content does not match its declared size or checksum, and when
a name flagged as UTF-8 is not. A signature inside an entry's content means
nothing, so a zip within a bundle is one file. A name without the UTF-8 flag is
read as UTF-8 when it is valid, and as CP437 otherwise. A Unicode Path field with
the checksum of the name replaces it, as in bsdtar and Python, and is checked
like any other name. The archives in
`tests/fixtures/project-bundle/archives` fix the result for both readers.

Traversal, absolute paths, drive prefixes such as `a:b.txt`, `\`, NUL and
repository metadata are refused on every platform, because a bundle travels
between them. When the import runs on Windows, both apps also refuse reserved
device names, trailing dots or spaces and the characters Windows forbids;
`tests/fixtures/project-bundle/entry-names.json` fixes the result of each name
for both. The preview takes the platform from the bridge and recognizes the Rust
shell by its bootstrap object, so it shows what the app that imports will do with
an unsafe path. These differences remain:

- Rust refuses the whole archive for an unsafe path that Electron skips and
  lists in the preview.
- Rust also refuses the whole archive for an oversized entry, but the preview
  lists it as skipped in both apps.
- Rust also treats `.hg` and `.svn` as repository metadata, and refuses empty
  path segments that Electron ignores.
- Electron refuses compressed data that goes on for more than 128 KiB after its
  stream ends, and Rust ignores it. Rust refuses a stored DEFLATE block whose
  length check is wrong, and Electron relies on the checksum of the content.

#### Playground URL imports

Playground links use a renderer-owned allowlist rather than the desktop HTTP
proxy or a generic backend fetcher. TypeScript Playground embeds compressed
source in the fragment, so the renderer decodes it without a request. A Go
Playground share URL contributes only its validated opaque id; the loader
constructs the fixed `https://play.golang.org/p/{id}.go` destination.

The TypeScript decoder enforces its output ceiling inside the LZ loop, before
joining the decoded string, and then checks the exact UTF-8 byte length. A
compact compression bomb therefore cannot allocate an unbounded source before
the normal 512 KiB rejection runs.

The remote path sends no credentials or referrer, rejects redirects and
non-plain-text responses, combines caller cancellation with a seven-second
timeout, and counts streamed bytes against a 512 KiB ceiling even when the
server omits or lies about `Content-Length`. State remains preview-only until
confirmation creates a tab. Providers without a stable public read contract
are rejected instead of expanding the network boundary.

### Event-style IPC

The push-style filesystem channels in this architecture are:

- `fs:changed`
- `fs:watcher-failed`
- `fs:watcher-degraded`

Flow:

1. The main process listens with `fs.watch(...)`.
2. When Node emits an event, the main process sends `fs:changed` back to the originating renderer with `{ rootId, relativePath, eventType, filename, canonicalPath? }`. `canonicalPath` is the native absolute path under the realpath of the watched directory, present when `filename` is known; `useGitStatus` matches it against the path `git:status` resolved for each tab so symlinked roots and case variants still refresh.
3. If watcher registration fails, the main process sends `fs:watcher-failed` with a typed diagnostic.
4. If the watcher reports sustained null-filename bursts, the main process sends `fs:watcher-degraded`.
5. The preload bridge exposes these as `window.lingua.fs.onChanged(callback)`, `onWatcherFailed(callback)`, and `onWatcherDegraded(callback)`.
6. Renderer hooks decide whether to refresh the active project tree or surface a status notice.

This split is important:

- `invoke/handle` is used for explicit user commands
- event subscriptions are used for asynchronous external changes and watcher-health diagnostics

### Security and safety layer

The file-system IPC handlers are not just thin pass-through wrappers.

They also enforce:

- blocked system/sensitive paths through [`src/main/ipc/permissions.ts`](../src/main/ipc/permissions.ts)
- safe entry names for rename operations
- confirmation dialogs for destructive deletes
- hidden-entry filtering for explorer cleanliness

Technical reason:

- once the renderer can request disk operations, the main process becomes the correct place to centralize guardrails

## Watch-state

### What watch-state means here

Watch-state is the coordination between:

- the active root watcher in the main process
- the `watchId` stored in the renderer project store
- the debounced refresh hook in the renderer

It exists to keep the explorer coherent when something changes on disk outside the current UI action.

Typical examples:

- a file is edited by another tool
- a folder is created in Finder/Explorer
- a build process writes generated files

### Desktop watch flow

The desktop watch flow is:

1. `openProject()` starts a watcher on the project root.
2. The main process stores a stop function in a `Map`.
3. Node's `fs.watch` emits coarse change events.
4. The main process forwards them as `fs:changed`, rewriting Windows `\`
   separators to `/` in `relativePath` so event paths match the renderer's
   tree and tab keys; `canonicalPath` keeps native separators.
5. `useProjectWatchSync()` debounces the burst and collects the touched
   relative paths.
6. Content `change` events that identify an open tab schedule a reload-from-disk notice.
7. The renderer calls `applyWatchChanges(changes)` with the
   collected paths, which re-reads only the affected directories and
   patches the tree in place.
8. When the batch cannot be scoped (null-filename burst, watcher
   degradation), the hook falls back to the full `refreshTree()` walk,
   which rebuilds the tree while preserving expanded paths.
9. After the refresh, loaded open tabs whose files vanished get one debounced stale-file notice.

### Why watch IDs are opaque

The current implementation returns an opaque UUID as the watcher ID.

That works because:

- the app only needs one watcher per project root
- watchers are internally keyed by `(rootId, resolved path)` in the main-process `Map`
- stopping a watcher conceptually means “stop watching this root”
- the renderer does not retain absolute filesystem paths as watcher IDs

This is intentionally simple. It is not trying to model multiple independent watchers under the same root, and it keeps local paths out of renderer-owned watcher state.

### Why watch events invalidate directories instead of being interpreted as semantic edits

This is one of the most important technical choices in the feature.

Node's `fs.watch` is useful, but not precise enough to drive tree mutations directly across platforms:

- rename events can mean create, delete, or rename
- some platforms coalesce events
- some tools emit bursts for a single conceptual action
- the watcher gives `filename`, but not a normalized semantic diff

So the project does **not** try to interpret the raw event stream as truth.

Instead it treats watch events as an invalidation signal, at directory
granularity:

- “something changed under these directories”
- debounce and coalesce the burst
- re-read the affected directories from disk (`applyWatchChanges()`)
  and patch the committed tree with what the `readdir` actually returned

History: before the incremental watcher path the invalidation was root-granular — every burst
triggered a full `refreshTree()` walk. The incremental path replaced it
as the hot path because full walks scaled poorly on large projects, but
the DESIGN principle is unchanged: disk is the source of truth and the
renderer never trusts the raw event semantics. The full walk survives
as the fallback for events that cannot be scoped (null filenames,
watcher degradation) and for boot/manual refresh.

Why this is technically safer:

- avoids platform-specific watcher logic in the renderer
- avoids stale or partially applied local tree patches (every patched
  directory reflects a real `readdir`, never an inferred edit)
- keeps the architecture deterministic even if the event stream is noisy

### Debounce behavior

The debounce currently lives in [`src/renderer/hooks/useProjectWatchSync.ts`](../src/renderer/hooks/useProjectWatchSync.ts).

Current value:

- `PROJECT_WATCH_REFRESH_DEBOUNCE_MS = 150`

Why debounce is used:

- external tools often emit multiple watch events for one change
- refreshing on every raw event would cause repeated `readdir` bursts and visual churn

### Where the watch subscription lives

The watch subscription is attached once near the top of the renderer app in [`src/renderer/App.tsx`](../src/renderer/App.tsx).

Why this is useful:

- the subscription survives normal layout/component swaps
- explorer synchronization is app-level infrastructure, not a local component concern

## Desktop vs web behavior

The `fs` API is intentionally shaped so the renderer can call the same surface in desktop and web.

However the watch semantics are different:

| Capability               | Desktop | Web                             |
| ------------------------ | ------- | ------------------------------- |
| Real directory picker    | Yes     | Yes, via File System Access API |
| Read/write/create/delete | Yes     | Yes, adapter-backed             |
| Native recursive watcher | Yes     | No                              |
| `onChanged` events       | Yes     | No-op                           |

The web implementation is in [`src/web/fs-adapter.ts`](../src/web/fs-adapter.ts).

The web adapters do not import renderer code at runtime.
[`src/web/adapter.ts`](../src/web/adapter.ts) installs `window.lingua` when
imported, with `fs-adapter.ts` behind its `fs` namespace. Both receive what they
need from the app through hooks: `configureWebAdapter` for translated copy and
the browser languages, and `configureWebFsAdapter` for status notices and
telemetry.

[`src/web/connectAdapters.ts`](../src/web/connectAdapters.ts) connects those
hooks, and [`src/web/main.tsx`](../src/web/main.tsx) imports it first, before
React, App and the stores evaluate. Those two files are the composition root and
the only ones in `src/web` allowed to import renderer code. An oxlint rule
rejects renderer imports everywhere else there; type-only imports stay allowed,
because they carry no runtime dependency.

Important limitation:

- `watchStart`, `watchStop`, and `onChanged` are deliberate no-ops in the browser adapter

Why:

- the browser does not provide a native recursive file watcher equivalent here
- pretending otherwise would create an unreliable contract

### Desktop userData profiles and license retention

Release builds keep the installed app's `userData` folder (`Lingua`). The dev
launchers (`app.isPackaged` false) use `Lingua Dev`, and builds packaged by the
local scripts, which set `-c.extraMetadata.linguaBuildChannel=local`, use
`Lingua Local`. Those scripts also set `-c.appId=com.lingua.app.local`: macOS
resolves the `lingua://` default handler by bundle id, so a local package that
shared `com.lingua.app` could be opened in place of the installed app.
`LINGUA_SMOKE_USER_DATA_DIR` still wins over all three. Only release builds
register `lingua://`; a dev launcher opts in with
`LINGUA_DEV_PROTOCOL_CLIENT=1`. The release workflow never passes the marker,
so forgetting it falls back to today's shared folder rather than splitting the
installed app's data or identity. `tests/build/localBuildChannel.test.ts` pins
both sides.

`src/main/license.ts` deletes `license.json`, and the web store drops the
`lingua-license` token, only when the token is dead: expired locally for a
time-bound tier, or refunded/expired according to the license server. A token
this build or the server cannot vouch for (`RETAINED_INVALID_REASONS` in
`src/shared/licenseRetention.ts`: `malformed`, `invalid-signature`,
`unsupported-tier`, `clock-skew`, `no-public-key`, `unknown-license`) stays
persisted with an `invalid` status, so it grants nothing, is never sent to the
server when local verification failed, and comes back the next time a build
that trusts its signing key loads it. **Remove license** still deletes it. The
renderer records each rejection in the Privacy & Trust log as
`License rejected (<reason>)`.

Main and the renderer read the entitled tier through one
`entitledTier(status, now)` in `src/shared/license.ts`, so a time-bound license
stops unlocking Pro-only main-side features, such as database connections, at
the same grace cutoff the UI uses, even in a session left open past it.

### Desktop renderer origin

Built desktop renderers load from `app://lingua/index.html`, which
`src/main/rendererProtocol.ts` serves from the renderer folder inside
`app.asar`. The scheme is standard and secure, with `supportFetchAPI`,
`corsEnabled` and `codeCache`. Chromium keeps no V8 code cache for `file://`, or
for a custom scheme registered without `codeCache`, so `file://` builds compiled
the whole bundle on every launch. The handler serves GET and HEAD for files
under the renderer folder only, and answers anything else with 404. A missing
file gets a network error, so a missing `index.html` fails startup with
`renderer-load/ERR_FAILED` instead of rendering an error body. Development
servers keep their loopback origin. The scheme is `app` because local model
servers such as Ollama accept `app://*` by default; `lingua-app://` drew a 403.
JavaScript responses carry a worker CSP header; see § Browser execution-worker
boundaries.

Every renderer byte passes through main's JavaScript on its way to the page.
Only the deprecated `registerFileProtocol` avoided that: an early prototype
measured main at about 41 MB with it against 61 MB with `net.fetch`, in the
first seconds of a launch. The handler keeps `net.fetch` because neither other
body `protocol.handle` accepts did better overall on packaged arm64 Electron 44
builds (5 rounds of cold and warm launches, against `net.fetch`):

- `fs.readFile` into a `Response`: main 4–12 MB smaller in the first seconds,
  then 32–39 MB larger once `esbuild.wasm` and Monaco load, because each file
  sits whole in main's memory.
- An `fs` stream through `Readable.toWeb`: main 2–6 MB smaller at 15 s, mixed
  after large loads (−10% to +17%), and the first TypeScript run 5–33% slower.

With `net.fetch`, main sits at about 61 MB 15 s into a warm launch and 72 MB
into a cold one.

CORS applies to the renderer's own requests on this origin, but no license-server
request depends on it. Activation, status, device removal, trial, education and
recovery all go through `window.lingua.license` to main
(`src/main/ipc/license.ts`), which validates the input and posts to the
allowlisted base URL in `src/main/licenseServer.ts`. The web build sends trial,
education and recovery with `fetch`; both surfaces build and parse them with
`src/shared/licenseFlowRequests.ts`. Desktop 2.2 and 2.3 still post trial,
education and recovery from the renderer, so the license Worker keeps
`app://lingua` in `CORS_ALLOWED_ORIGINS` until those builds are unsupported.

Chromium keys storage by origin, so `src/main/rendererStorageMigration.ts`
calls `migrateOrigin()` from `@electron-stagewright/origin-migration` to copy the
renderer's `localStorage` and origin private file system (the persisted SQL
database) from the `file://` origin of earlier builds before the first load.
`createWindow` runs it after the hidden main window exists, so closing the
migration pages cannot fire `window-all-closed`. A hidden page on a blank file in
a private temp folder reads the old origin, and a hidden page on
`app://lingua/.lingua/blank.html` (served with the package's
`blankDocumentResponse()`) writes the new one. It runs once per profile:
`renderer-origin-migration.json` in `userData` records the result and counts.
Lingua passes that name as `markerFile`, because builds before the package wrote
it; with the package default, migrated profiles would copy again and a retry
could restore files the user deleted. The package's README lists the copy's
guarantees: `localStorage` first without overwriting keys, files staged and
moved database before WAL, an orphan WAL never copied, progress recorded group by
group, and three attempts at most, the first spent before any page opens. A
marker the package cannot read counts as done. Earlier builds staged under
`.lingua-migrating` and set WALs aside as `.lingua-previous`; a failed attempt of
theirs can leave such files on the new origin, where they are inert. Clearing
the SQL database removes those and the package's `.origin-migration-staging` and
`.origin-migration-previous` leftovers too. The Dock or
taskbar shows the copy's progress, and five minutes bound the whole attempt. A
failure is logged by its error name, the app opens anyway, and the renderer
shows a warning that says whether the next launch retries (`result.final`).

The `file://` copy stays in place, so an older build still opens with it. It
also means data cleared in the app afterwards still sits in that copy: env
values, the SQL database, or an AI key an older build stored in plain text.
Removing it, for example with `session.clearStorageData({ origin: 'file://' })`
once a later version runs, is an open decision. There is no disk probe for a fresh
profile, because Chromium creates `Local Storage` before any page loads; the
first launch of a new profile opens the reading page once, about 100 ms.

Release builds turn the `GrantFileProtocolExtraPrivileges` fuse off
(`tests/build/electronFuses.test.ts`). Without it Chromium still lets a
`file://` page read its origin private file system but denies its
`localStorage`, so a profile that comes straight from a `file://` build keeps
its SQL database and loses settings, sessions and layouts; the marker records
`localStorageUnreadable`. A profile migrated by a build that still had the fuse
is unaffected.

The renderer uses no IndexedDB, CacheStorage or cookies;
`tests/build/rendererOriginStorage.test.ts` fails if that changes before the
migration covers it. `scripts/smoke-origin-migration.mjs` seeds a profile the
way earlier builds wrote it and proves the copy, the single run, the retained
`file://` copy and the code cache on real Electron.

### Web offline cache

The web build's service worker ([`public/sw.js`](../public/sw.js)) decides per
request origin, so the offline cache holds the app and its runtimes and never
the user's own traffic:

| Request | Strategy |
| --- | --- |
| App origin: scripts, styles, WASM | cache first |
| App origin: page navigations and the sandbox document | network first; offline, a navigation falls back to the cached shell |
| Runtime asset hosts (`downloads.linguacode.dev`, `files.pythonhosted.org`) | cache first |
| Python package index (`pypi.org`) | network first, cached copy when offline |
| Lingua API hosts (license, update) | not handled |
| Any other origin | not handled |

The last row is the HTTP workspace and `fetch` in run code. A cached answer
there would be replayed for every later request to the same URL, whatever its
`Authorization` header, so those requests always go to the network. Changing a
strategy needs a `CACHE_VERSION` bump: activation deletes older caches.

## HTTP workspace, utilities and secret vault

### Guarded HTTP workspace transport

`src/node/networkTargetPolicy.ts` is the shared destination-policy leaf for
HTTP/SSE (both desktop main and `lingua-cli`) and WebSocket. It owns URL parsing, caller-selected scheme validation,
private-address classification and validation of all lookup results. It imports
only Node's address classifier, creates no transport, and keeps no DNS cache or
mutable singleton. Lookup evidence is returned unchanged for socket pinning.
The lookup takes the caller's abort signal, so Stop and the request deadline
settle a resolution that never answers; an aborted lookup is reported as the
caller's cancel or timeout, never as a policy rejection.

`httpProxy.ts` owns HTTP redirects, credentials, undici dispatchers and body/SSE
limits; `httpWebSocket.ts` owns handshake, messages, redirects-off and socket
cancellation. Both import the policy directly. Each transport retains its own
protocol set, default lookup, timeout and private-host opt-in. The historical
policy exports from `httpProxy.ts` remain compatibility aliases; new consumers
should use the neutral leaf rather than depend on an HTTP implementation.

`tests/main/networkTargetPolicy.test.ts` locks dependency direction, historical
function/type identities and deterministic lookup/error semantics without live
network access. Existing HTTP, WebSocket and IPC suites continue covering their
transport-specific behavior. The extraction changes ownership only; it does not
extend accepted destinations or promise an additional sandbox.

Each proxied hop is timed (`httpProxyTiming.ts`): the guarded lookup gives
DNS, and a connector wrapped around undici's `buildConnector` marks when the
socket was requested, when TCP connected and when it was ready after TLS, then
the proxy marks the response headers and the end of the body. Because that
connector replaces the one `Agent` would build, it carries `allowH2: false` and
the pinned lookup itself. Only the hop that answered is split into phases;
earlier redirect hops are counted and summed. Streams carry no timing, and the
web build has none, since `fetch` exposes only the total. A response's
`timing` is optional; a malformed one in persisted history is dropped and the
response kept.

The HTTP workspace has one renderer orchestration path for environment
interpolation, capture chaining, assertion evaluation, secret masking, history,
and Capsules. Only the network transport varies by platform:

- Web uses browser `fetch` and `WebSocket`, retaining browser CORS,
  mixed-content, forbidden-header, and private-network enforcement.
- Desktop uses the optional `window.lingua.http` typed bridge. Main owns each
  run by renderer id plus opaque run id, aborts it when the renderer is
  destroyed, reloaded or crashes, and emits only bounded progress events,
  coalesced to at most one every 100 ms with the latest body always delivered.
- AI explain's My endpoint reuses the desktop bridge through
  `src/renderer/runtime/aiProxyFetch.ts`. It always sends
  `allowPrivateHosts: false`, raises the SSE message cap with
  `maxStreamMessages` (validated in the handler, at most
  `MAX_STREAM_MESSAGES_CEILING`; the default stays `MAX_STREAM_MESSAGES`),
  asks for `progress: 'delta'` so each update carries only the appended text,
  caps a non-streaming answer at the AI client's own response budget with
  `maxResponseBodyBytes` (at most `MAX_RESPONSE_BODY_BYTES`), and opens its
  stream at the first progress event, which reports the final hop's status and
  content type. The final response still carries the whole body. The key
  travels to main in that run's request headers. See `docs/LOCAL_AI_ADR.md` § Modes and transport.
- HTTP and SSE resolve and validate every redirect hop, remove authorization,
  cookie, proxy authorization, auth-injected, and user-sensitive headers when
  crossing origins, and pin undici's socket lookup to the addresses that passed
  the SSRF guard.
- WebSocket validates and pins the handshake target, disables redirects, caps
  messages and bytes, disables compression, and closes on cancel or timeout.
- Private, loopback, link-local, CGNAT, multicast, and reserved targets fail
  closed unless the user enables the desktop-only private-host setting.
  IPv6 forms that carry an IPv4 destination are classified by that IPv4:
  IPv4-mapped, IPv4-compatible, IPv4-translated (`::ffff:0:0:0/96`), NAT64
  well-known (`64:ff9b::/96`) and 6to4 (`2002::/16`), so a NAT64 address of a
  public host stays reachable on IPv6-only networks while one of loopback or
  cloud metadata does not. Any other IPv6 address outside global unicast
  (`2000::/3`) is private, which covers the NAT64 local-use prefix
  (`64:ff9b:1::/48`), discard-only (`100::/64`), unique-local, link-local,
  site-local (`fec0::/10`), multicast and every IETF-reserved block. Inside
  `2000::/3`, Teredo (`2001::/32`, whose server and inverted client IPv4 are
  both caller-chosen), benchmarking (`2001:2::/48`) and documentation
  (`2001:db8::/32`, `3fff::/20`) are private too. The `localhost` fast path
  also matches the trailing-dot spelling (`localhost.`).

Offline, the HTTP editor holds a send instead of failing it
(`stores/httpOfflineQueueStore.ts`, `useHttpOfflineSend.ts`). The queue is in
memory only and keeps one request id per request, with no request content, so
no resolved secret is ever stored: the request is read from the collection and
interpolated when it finally sends. Hosts that answer without the internet
(loopback, private and link-local addresses, single-label names, and names under
`.localhost`, `.local`, `.test`, `.internal`, `.lan` or `.home.arpa`), streamed
transports and pipelines never queue. Whenever the app is online with held
entries, including when the HTTP tab opens after the connection came back,
held reads (GET, HEAD, OPTIONS) send one at a time and writes wait for Send now.
The drain picks each next entry from the live queue, so one queued while a send
is pending is not stranded. A held read stays queued while a request, chain,
pipeline or stream is running, because its send would abort that run or be
refused; Stop ends the wait and leaves the read for Send now. Held writes are
ready for Send now as soon as the app is online, and a replayed read that
another send aborts goes back in the queue.

Variables resolve from three scopes:
collection (`collectionVariables` in the workspace store), the active
environment and the request's own `variables`. `layeredEnvironment` in
`src/shared/httpEnvironment.ts` joins them into one environment whose rows run
from lowest to highest precedence, so the existing last-row-wins lookups,
secret masking and response scrubbing apply to every scope unchanged;
`variableSources` says which scope supplies each key for the colours. Secret
values of the new scopes follow the environments' vault rules, and
`maskSecretsForCapsule` also blanks secret request variables. The store's
`partialize` runs `maskPersistedHttpData`: responses stay raw in the session so
chain tags can read them, but the stored copies and snapshots mask every secret
value, including tokens a capture rule surfaced after the send.

A variable that another request's
capture rule writes is a chain tag (`src/shared/httpChain.ts`): the graph is
read from the capture rules, never stored, and each request keeps only a
per-tag sending rule (`chainRules`). Tag values form a `chain` layer between
the environment and the request in `layeredEnvironment`, read from the
source's latest response when it is 2xx (the first capturer in list order wins), so masking and scrubbing apply as for any scope;
a tag whose key is secret elsewhere, or looks like a credential, stays secret.
Before a send, `httpWorkspaceRunner` sends the sources the rules ask for in
dependency order (`chainOrder`), each with chains skipped, one chain at a
time, and stops on any response outside 2xx; a cycle, a chain deeper than 20
or a stream source is refused before sending. When a value the chain just
captured sets a request's scheme or host (`chainedOrigin`), that send waits for
the user to confirm the resolved origin; the approval is discarded if what the
request sends resolves to anything else by then. Explicit pipelines also skip chains.

A request can keep a snapshot
(`HttpRequestV1.snapshot`): the status and the recorded body, already masked
like every recorded response, capped at 256 KB, plus its scrubbers.
`src/shared/httpSnapshot.ts` scrubs both sides at compare time and diffs them
by JSON path (by line otherwise); a non-empty diff counts as a failed check in
the response strip and fails a pipeline step.

Named request pipelines are renderer orchestration, not a second transport.
They run no more than 20 enabled ordinary-HTTP steps in order, read the
active environment's current values for each step, and stop after transport, HTTP, assertion or snapshot
failure unless the saved pipeline says to continue. A chain or pipeline belongs
to the environment it started in: it stops before the next send when another one
becomes active, and no send writes its captures into an environment it was not
sent with. SSE and WebSocket
sessions are intentionally excluded because a long-lived connection has no
deterministic next-step boundary. Each settled step keeps a report in the run
snapshot, in memory only: its time, status text, the first failing check (or
the first check) with the value received, and the values it captured. A
capture whose variable is a known secret, looks like a credential or holds a
JSON Web Token keeps its name and source but never its value.

**Open as JS tab** (`src/shared/httpJsTab.ts`)
is a deliberate exit from this path: the tab is user code, so its `fetch` gets
only the Worker's `networkGuard`, with no SSRF guard, redirect header stripping,
response caps or masking at send time. That is why the generated source reads
placeholders the user fills in, and never receives a secret from the workspace.

### Clipboard suggestions in Utilities

`useClipboardSuggestion` reads the clipboard when the Utilities tab becomes active and on
window focus, with no polling, behind `DEV_UTILITIES` and
`utilitiesClipboardOnFocusConsent`. It skips browsers whose Permissions API cannot report
`clipboard-read`, where each read could prompt, and a read on focus never asks. A value
`classifyClipboard` recognizes stays in that hook's component state with its kind, and
the hook clears it when the tab deactivates or access goes away. `useLauncherPreviews`
runs the shared adapters on it (`launcherPreviews.ts`; the QR version comes from a
capacity table in `shared/utilities/qrCapacity.ts`, so the QR encoder never loads) and
keeps the previews keyed to that same value, so they go with it. The text never
reaches a store, persisted state, a log or telemetry, and no preview quotes it.

### Utility pipeline run controls

On every tier, Free's slice included and with no clipboard consent, steps can carry `disabled` and `breakpoint`, and a pipeline
`autoBake`. All three are additive to version 1 and only `true` survives a parse. `runPipeline` reports
`disabled` and `paused` step statuses, which the aggregate telemetry status does not count,
so `PIPELINE_RUN_STATUSES` is unchanged. Auto-bake lives in `UtilityPipelinePanel`: it
debounces, never overlaps a run, and records no telemetry. Continue re-runs with the
breakpoints up to that step removed, for that run only, rather than resuming, since each
run owns a worker. `sendOutputToNewPipeline` and the results' Send set the transient
`pendingRunPipelineId`, which the panel runs once that pipeline is on screen. A pipeline
made from a tool also stores `sourceToolId`, the tool's catalog id and never data, also
additive to version 1 (a lowercase id survives a parse, export and import, but not a
reload, since the input it names does not persist); writing the input drops it, and the
label shows only over a non-empty input. The Send cards rank adapters by the output's shape and preview each by
running the same shared adapter on the output in the renderer (`sendTargets.ts`), in
memory only and only up to the launcher's preview size cap.

`runPipeline`'s step timer lives in the worker, so a synchronous adapter starves it.
`runPipelineOffThread` keeps a main-thread deadline, re-armed on each reported step, that
terminates the worker and settles with `outcomeOfStalledRun`. It settles rather than
failing because the inline fallback would hang the renderer on the same step. Resetting or
unmounting `useUtilityPipelineRun` aborts the worker too.

### Utility pipeline export

**Save as JS snippet** on a utility pipeline
(`src/shared/utilityPipelineJs.ts`). It emits one block per step from the step's
parsed options, with the engine's fallback to defaults, and never reads the
pipeline's input. The utilities remain the source of truth: each template is a
second implementation, and `tests/shared/utilityPipelineJs.test.ts` runs both over
the same inputs and fails when they disagree. A new adapter has to add a template
or join the list that stays a comment.

### Developer utility pop-out windows

The Electron build lets any tool in `DEVELOPER_UTILITY_IDS` (`src/shared/developerUtilityIds.ts`)
detach into a compact standalone `BrowserWindow` managed by `src/main/utilityPopout.ts`
and exposed through `validatedHandle` channels in `src/main/ipc/utilityPopout.ts`.
`utility-popout:open` validates the utility id against the shared allowlist,
deduplicates windows per tool, enforces a window cap (`MAX_UTILITY_POPOUT_WINDOWS`),
and loads `UtilityPopoutApp` lazily via `?utility-popout=<id>` (`src/shared/utilityPopout.ts`)
so initial app startup does not change.

- **Security and cleanup**: pop-out windows inherit `contextIsolation: true`,
  `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, the preload script,
  denied `window.open`, prevented webview attachment, and `isAllowedNavigationTarget`
  navigation/redirect guards. Sender ownership is checked by `WebContents.id` on
  `utility-popout:set-always-on-top`, and `closed` / `disposeAll()` clean up maps
  and native windows on close or quit.
- **Window lifecycle**: closing the main workspace window closes only `mainWindow`
  when pop-out windows remain open (unless a full quit is in progress), while Dock
  activation or `utility-popout:focus-main` recreates `mainWindow` cleanly.
- **Theme sync and web fallback**: theme and locale synchronize across windows via
  `useSettingsStore`'s `localStorage` cross-tab sync paired with main-process
  `utility-popout:sync-theme` -> `utility-popout:theme-changed` updates (including
  native `BrowserWindow.setBackgroundColor`). On web builds (`src/web/adapter.ts`),
  `window.lingua.utilityPopout` is omitted so desktop pop-out controls stay hidden,
  while `src/web/main.tsx` still mounts `?utility-popout=<id>` directly in a standalone route.

### Encrypted secret vault

The HTTP workspace's secret variable values (environment, collection and request), the AI API key and saved
database connection passwords live in the desktop secret vault, not in
localStorage. `src/main/secretStore.ts` encrypts
each value with Electron `safeStorage` and writes one file per id under
`userData/secrets` (atomic tmp + rename, mode 0600). Ids are namespaced
(`ai.api-key`, `http-env.<environment>.<variable>`, `db.<connection id>`; the HTTP
collection uses `collection` and a request `request-<id>` as the environment
segment) and limited to a
filename-safe charset by `src/shared/secretVault.ts`; the `secrets:*` handlers
in `src/main/ipc/secrets.ts` validate every id, prefix and value size before
touching the store. `db.` ids are main-only: the `secrets:*` channels refuse
them, and `sqlDbService.ts` hands the password to the SQL host, never to the
renderer (see Database connections and the SQL host).

When the OS offers no real keyring (encryption unavailable, or Linux reports a
backend other than libsecret or KWallet, such as `basic_text`) the store
reports `session` mode and would keep values in memory only. The AI and HTTP
stores do not use the vault in that mode, so their values keep today's
localStorage storage and nothing saved earlier is lost on restart. Settings ›
AI and the HTTP environment manager say so with the "No system keyring
available" note. Database passwords are never stored in that mode: the
connection sheet offers only Ask each session, which keeps the password in
main's memory until quit.

The renderer still decrypts the value into memory to send a request, because
the AI client and HTTP interpolation run in the renderer today; the vault
removes the plaintext copy at rest. The persisted stores keep the variable
rows with blanked secret values. On first launch after upgrading, each store
copies its plaintext values into the vault, reads them back, and only then
rewrites its localStorage blob; a failed write keeps the plaintext copy. The
AI blob records `apiKeyInVault`, so a key whose vault delete failed is not
loaded back on the next boot. Only environment variables flagged secret and the AI key are vaulted; Auth-tab
credentials and explicit `Authorization` header rows still persist in plain,
as `httpWorkspaceSchema.ts` documents. Web builds have no vault and keep values in browser storage,
which Settings says next to the field. Settings › Recovery › Reset everything
also deletes the vault entries.

## Browser execution-worker boundaries

JavaScript/TypeScript and Python keep their Vite worker filenames stable while
their implementations are divided by reason to change:

```mermaid
flowchart LR
    JR["JS and TS runners"] --> JE["js-worker.ts<br/>stable entrypoint"]
    PR["Python runner and installer"] --> PE["python-worker.ts<br/>stable entrypoint"]
    JE --> JP["protocol"]
    JE --> JX["execution"]
    JX --> JS["serialization"]
    JX --> JA["runtime bridges"]
    PE --> PP["protocol"]
    PE --> PX["execution"]
    PE --> PD["dependency adapter"]
    PX --> PS["serialization and Python sources"]
    PX --> PA["persistent Pyodide adapter"]
    PD --> PA
```

Only `js-worker.ts` and `python-worker.ts` register message listeners. Runners
continue constructing those exact URLs; responsibility modules are internal to
the worker bundle. Protocol unions close every inbound discriminator, while
`tests/workers/workerArchitecture.test.ts` guards listener ownership,
production-consumer boundaries, and per-module review budgets. Stateful
runtime adapters are created once per worker so boot-global snapshots,
notebook namespaces, installed Python packages, and Pyodide streams retain the
same lifetime they had before the split. The web Python runner evicts an idle
Pyodide worker after 10 minutes, but never while a run, a package install or
list, or a notebook scope holds it, and never once micropip installed a package
in that worker, so installed packages and notebook state survive idle time.

The network policy for running code is enforced
inside these workers by `networkGuard.ts`, which wraps `fetch`,
`XMLHttpRequest`, `WebSocket`, `EventSource`, `WebTransport`,
`WebSocketStream`, `Cache.add` and nested workers, leaving no prototype path
back to the originals. It captures the built-ins it relies on (`URL`, the
`Request.url` getter, string and array helpers) before user code runs, refuses
any target it cannot classify, and the worker entries drop untrusted `message`
events, so running code cannot forge a decision or a new policy. The renderer
side validates every network message and caps open questions and log entries
per run. The wrappers stay installed for the worker's life, and a run's policy
stays in force until the next run starts, so work user code leaves scheduled is
checked too. Runtime loading passes: Pyodide installs the guard at worker start
because `pyodide.http` captures `fetch` on import, its index URL is always
allowed, and package installs Lingua starts may reach PyPI's hosts through `exempt`. Under Ask, the
worker posts `network-request` and awaits `network-decision`; the runner pauses
its kill timer while any question is open and re-arms the full budget once the
last is answered, as for a debugger pause. Ruby's synchronous eval
cannot wait, so it never asks. The guard is best effort, not a sandbox: an API
it does not wrap, such as a dynamic `import()` of a URL, is not stopped by it;
packaged desktop builds close that one with a worker CSP, below.

On packaged desktop builds the renderer and its workers run on the
`app://lingua` origin (see § Desktop renderer origin), so CORS applies to their
requests and Chromium refuses `file:` URLs, as in the web build. The meta CSP in
`index.html` binds the page only, since a worker takes its CSP from its script
response, so the protocol handler sends one with every JavaScript file
(`src/main/workerCsp.ts`, by the built file's name). The JS/TS, Pyodide, Ruby
WASM and Go workers may evaluate code and compile WebAssembly but load scripts
only from the app or a blob: a dynamic `import()` or `importScripts()` of a
remote URL, and a remote `FontFace` source, are refused in every mode, Allow
included. The header is fixed for a worker's life while the network policy is
chosen per run, so `connect-src` stays as wide as Allow (`https:`, `wss:`,
`http:`, `ws:`; Chromium does not count plain http from the app origin as mixed
content) and, in the JS/TS, Pyodide and Ruby workers, the guard decides each
request. The Go worker has no guard. Under Allow no guard runs: code reaches any
host and reads what CORS lets it read, and it can still fetch a script's text
and evaluate it, so the CSP is no boundary against remote code there. Send's
protections in `httpProxy.ts` live in the main process and do not cover it.
Under Ask and Block the guard refuses local URLs outside the renderer root,
which it takes as the parent of the worker's own `assets/` folder, and the CSP
stops a remote script arriving by import. A JSON module import
(`import(url, { with: { type: 'json' } })`) is checked against `connect-src`,
not `script-src`, so it still reaches any host past the guard in every mode;
only a stricter header per run would close that. DuckDB's worker keeps the wide
`connect-src` for remote files but evaluates no JavaScript, and Monaco's
workers and the diff and pipeline worker reach only the app. Every JavaScript
file the scheme serves carries a policy: one the table does not list gets the
runtime policy, whatever spelling of its URL loaded it.
`tests/main/workerCsp.test.ts` fails when the renderer starts a worker entry the
policy table does not list, and `scripts/smoke-worker-csp.mjs` checks the
headers and their enforcement inside real workers. Development servers and the
web build send no worker CSP.

`ExecutionContext.blockNetwork` blocks every host for one run whatever the
policy says; it can only tighten the policy, never loosen it. Edit with AI
(`runtime/aiEditPreview.ts`) uses it, on the user's Run preview click, to run
the file before and after the AI's change with a 5 s timeout. Both runs use the redacted file the model saw, so the
file they run holds no secret that was masked from it; on packaged desktop the
limits above still apply to what that code can import. They stay outside the
tab's console,
results and history; blocked hosts still reach the Privacy & Trust log, as for
any other run. Both runs go to a new runner instance, never the shared
`runnerManager` one, and the runner is stopped afterwards, terminating its
worker. That way a tab's own run is never interrupted, and timers, tasks or
patched globals the AI's code leaves behind die with that worker instead of
running later under the tab's own network policy. For Python this boots a
second Pyodide, created with `new PythonRunner(true)`: that isolated runner
sends no user env vars and leaves the shared boot progress alone. A runner
that rejects is reported as a failed run, so the dialog never waits forever.

The Python runner lets one execution reach that persistent worker at a time.
A new `execute()` stops a run already in flight by terminating the worker, so
the new call boots Pyodide again. A call still waiting for the boot holds no
run id to stop, so the runner numbers every call before awaiting the boot and
only the newest waiter posts once the boot resolves; older waiters settle as
stopped and the boot stays in place. Runs posted together would interleave at
every `await` over the runtime's shared capture buffers and lose their
magic-comment and auto-log rows. `tests/runners/python.test.ts` covers the
boot overlap.

The WASM Ruby runner applies the same rule to its persistent worker. A new
`execute()` stops a run already in flight by terminating the worker, and a
call still waiting for the Ruby boot is numbered so that only the newest
waiter posts once the boot resolves; older waiters settle as stopped and the
boot stays in place. The Ruby worker evaluates each run synchronously, so runs
posted together would execute back to back rather than interleave, but the
runner would drop the older run's `done` reply by run id. That run would then
settle only when its kill timer fired, terminating the worker under whichever
run was using it and forcing the next run to boot Ruby again.
`tests/runners/ruby.test.ts` covers the boot overlap.

Once a run is posted, the Python and WASM Ruby runners also listen for the
worker's `error` event. A crash settles that run as an error at once and drops
the worker so the next run boots fresh, rather than waiting for the kill timer
to report a timeout. The boot keeps its own listener inside the init handshake,
so a crash there still reports a load failure. The Ruby dispatcher counts
`stop()` calls, so a Stop that lands while system Ruby detection is pending
settles the run as stopped instead of spawning `ruby` afterwards; the system
path runs against the run context's file path.

The Browser preview runner needs the iframe its panel registers. A manual run
brings the Browser preview tab to the front and waits up to 1.5 s for the panel
to mount before reporting it missing; Stop ends that wait. A live refresh never
switches bottom tabs: with no panel mounted it settles as stopped without an
error. A panel that unmounts mid-run stops the run instead of leaving it to the
deadline.

### Manual run ownership and cancellation

All manual controls claim an in-memory session before loading the execution
controller. That session, not a shared running boolean, owns runner preparation,
stream delivery, history/capsule publication and teardown. Stop revokes publication
synchronously, marks the run stopped and invokes only cancellation callbacks
registered by that session. Closing its editor tab cancels the same session.
A late result, rejected preparation or finalizer cannot mutate the next run.

Runtime initialization can be shared and may finish after cancellation; a cancelled
waiter must never execute when that initialization resolves. Physical stop is
registered only after a regular runner is ready. Native debugger adapters register
their already-loaded stop operation before starting the debugger and retain their
own start-generation fence. Stop never loads a global stop function asynchronously.

Console frame callbacks and capsule construction recheck ownership before writes.
Only a current session publishes a completed snapshot or history entry. Run identity
is not persisted in tabs, settings, history or `RunCapsuleV1`, so existing saved
sessions remain compatible. Regression coverage exercises Stop → Run → late result,
cancelled preparation, closed tabs and cancellation during capsule construction.

The result store mirrors the active tab only. A current session writes inline
results, the dock's run status, countdown and termination pill only while its tab is active; switching tabs
mid-run still lets it log to the console, record history and set that tab's
execution badge. A Scratchpad tab whose auto-run was skipped because a manual run
held the runner is scheduled once the session releases. Auto-run keys on its run
inputs, not the tab object, so a save or panel toggle never aborts an in-flight
auto-run, and a discarded auto-run never clears a newer run's countdown or pill.
Recipe Run + Test claims the same session, so the toolbar Stop reaches its worker.

Notebook JavaScript/TypeScript and Python cells run on the same language-keyed
runners as Worker-mode JavaScript and Python editor tabs, and those runners
terminate any run in flight when a new one starts. A running cell therefore
claims its runner in memory before its first await. While the claim is held,
Scratchpad auto-run on that runner waits and is scheduled on release, a manual
run on it shows an info notice instead of starting, and another notebook's cell
is refused. A cell refuses to start while a manual run uses its runner. An
auto-run a cell preempts discards its result and runs again on release. Notebook
Stop and notebook disposal stop only the runner their in-flight cell holds.

### Execution outcomes and captured errors

A top-level `ExecutionResult.error` describes an aborting failure. A magic-comment
or auto-log `isError` capture does not abort later independent expressions, but it
still makes the run an error rather than a successful restoration target.
`executionOutcome.ts` centralizes that distinction for manual and automatic runs,
console summaries, diagnostics and history/capsules. Explicit stopped and timeout
outcomes take precedence over errors captured before termination. The original
capture remains the inline error; it is not copied into a synthetic top-level
runner error. Only clean successes replace the last successful snapshot.

### Captured output order and Python failures

Console captures may carry a transient, run-local `captureOrder`. Presentation
reconstructs that observed order across stdout/stderr only when every entry has
a valid, distinct sequence. Legacy independently buffered pipes retain their
per-stream order; no causal order between operating-system pipes is claimed.
Manual streaming reconciles returned captures by object identity, never by text.
Streaming obeys the per-run console caps: a runner streams an entry only when the
cap kept it, the truncation marker once, and nothing after stderr's byte cap
trips. Native Ruby and Node runs split each pipe into one row per line.
Final publication does not replay already streamed output. A runtime diagnostic
copy is distinct from independent user stderr, even when their text is identical.
No persisted session or RunCapsuleV1 schema changes are required.

The Python worker executes original source through the public `eval_code_async`
evaluator, with the same explicit namespace, final-expression and top-level-await
semantics. A small boundary restores original stdout/stderr before rejection
crosses into JavaScript. Pyodide formats exceptions through its original stderr
file descriptor; leaving a redirected StringIO installed would turn the traceback
into user output and leave the rejected error's message empty. Rejection is never
classified by message truthiness. Ordered print entries are emitted once, not
replayed again from the stderr buffer. The preamble hands them to the worker in
batches while user code runs: a print flushes the pending batch once 50 ms have
passed since the last one, a wrapped `time.sleep` flushes before sleeping (and is
restored after the run), rich media flushes before it posts, and the end-of-run
dump carries the rest. Capture order
continues across batches, the 5000-entry cap counts every entry posted, and a
progress bar already sent is sent again on update for the console to redraw. Python's innermost user frame owns the
primary coordinate; synthetic worker frames are not filesystem links. Real local
Pyodide tests cover failure, recovery, notebook namespaces and stream restoration.

### Source coordinates through instrumentation

JS/TS transforms retain the original expression characters and emit high-resolution
source maps only when requested by a runner. Maps are passed newest-first through
the worker protocol: debugger or timeline instrumentation, TypeScript
transpilation, timing, captures and loop guards. Both console origins and execution errors use the same
map chain, including structured errors from non-fatal captures. TypeScript that
desktop main strips with Node keeps every position and adds no map. TypeScript parse
errors use esbuild's structured locations, not numbers extracted from its message.

The worker labels the dynamic function with a synthetic source URL and measures
the engine's prelude with an inert probe. It does not assume a universal two-line
offset. If the engine rejects JavaScript syntax without a source frame, the
existing Acorn parser supplies a diagnostic location; it never evaluates code or
prevents engine-valid code from running. Unmapped generated helpers and malformed
maps stay unknown rather than reporting a guessed original position. Synthetic
source labels are not filesystem paths and do not advertise cross-file links.

Mapped error frames carry explicit provenance. The worker identifies its own
runtime files from the inert probe, while unknown dependency frames stay visible.
The console shows user/unknown frames before collapsed, keyboard-accessible runtime
details; runtime frames never advertise an editor link. Legacy stacks and Python
cause chains retain their original order. The same mapper is passed into the
bounded rich-value serializer for logged Errors, including object, Map, Set and
table cells, without mutating user Error objects. Unreadable stacks retain the
message fallback. No new persisted session format is required.

### Mirrored WASM integrity and failure recovery

Production web builds pin Ruby and DuckDB mirror downloads to the SHA-256
computed from the lockfile-verified build inputs. Ruby tees its response so
compilation overlaps downloading, but the module is not returned for
instantiation until the digest matches. This is streaming compilation, not a
constant-memory hash: Web Crypto still requires an accumulated byte buffer.

DuckDB requires a URL, so its download uses browser Subresource Integrity
before creating a blob URL. SRI rejection can represent a network error,
tampered bytes, or an HTTP error body whose digest does not match. The browser
hides that HTTP status; this path makes one attempt and surfaces the existing
engine-load failure for explicit user retry. It never retries without integrity
or guesses a status. Non-SRI requests retain bounded network/5xx retries and
return deterministic 4xx responses without retrying.

Same-origin development and standard E2E builds do not enter these verified
branches. Qualify the production-shaped branches separately with matching and
mismatched assets; deployed mirror CORS remains an independent operational gate.

## Run output, debugging and recording

### UTF-8 text budgets

`shared/utf8.ts` owns byte counting and code-point-safe prefix truncation for
worker results, CLI output, Capsule streams, and share-link stdin. It depends
only on standard text encoders, not Node or renderer APIs. Truncation preserves
a leading U+FEFF as payload data and never splits a valid surrogate pair.

Worker serialized values reserve space for the localized truncation marker
inside their 64 KiB UTF-8 budget through the shared `truncateUtf8WithMarker`
clipper; even a marker that fills or exceeds that budget is bounded first. Share-link stdin uses the same prefix helper in both
the builder and decoder with its separate 4 KiB budget. Existing byte-counter
exports remain compatibility facades, and unrelated domain limits are unchanged.

Native captures in `spawnNativeRun` and `nativeDependencyInstall` also measure
the UTF-8 byte length of decoded stdout and stderr independently, counting only
each newly decoded chunk rather than re-encoding the growing capture. Their native
clipper delegates to the same `truncateUtf8WithMarker`, reserves marker bytes within the
same cap, and keeps whole source and marker code points, including a leading
U+FEFF. Exact-limit output is unchanged. If a marker exceeds the cap, only its
longest fitting code-point-safe prefix is reserved; remaining room may hold a
source prefix. No source character or complete marker is forced past the cap,
so a zero budget captures nothing and a very small cap may omit the marker.
The shared clipper rounds fractional caps down to whole bytes and clamps
negative caps to zero before cutting.
Normal-headroom ASCII output keeps its prior prefix and full marker. The Go
compile error path and the Rust debugger's joined stderr/stdout compile
diagnostics use the same clipper; the former UTF-16 `truncateBytes` helper is
gone. The JavaScript dependency-install log in `dependencies.ts` still caps its
streamed log by UTF-16 code units and is not covered by this guarantee.

These limits bound captured decoded text, not raw pipe bytes or observer
delivery. A native run still notifies its observer with the decoded crossing
chunk before clipping, then detaches that pipe's data listener and drains it
with `resume()` rather than closing it. Native installs retain their listener
and ignore later chunks after clipping. Neither clipping path kills the child
or changes cancellation, exit mapping, process ownership, or the streaming
UTF-8 decoder. Buffer chunks split inside a character are decoded before
budgeting; malformed bytes follow the decoder's existing replacement behavior.
Deterministic mocked-stream tests cover these boundaries without a toolchain
or network request.
The manually dispatched macOS desktop-bundle CI job launches the built Electron app
with an isolated profile and exercises real renderer-to-main Node IPC via
`node scripts/smoke-native-output.mjs`: finite mixed Unicode output on both
pipes, Stop after stdout clipping, and a clean subsequent run. Its fixtures
use no dependency install or external service. This is an unpackaged native
app check; it does not qualify installers, signing, or other native runtimes.
The same job then packages an ad-hoc signed `--dir` app and runs
`pnpm run smoke:desktop:packaged` against it, so the packaged renderer path the
release smoke depends on can be qualified before a release; signing, notarization and
updater manifests remain release-only.

### Debugger expression boundary

JavaScript and TypeScript debugging uses two distinct execution surfaces. The
program itself runs in the JS worker, while user-authored breakpoint
conditions, watches, and logpoint placeholders pass through
`workers/debuggerExpression.ts`. That module never delegates to `eval`,
`Function`, or a runtime global. It parses one expression with Acorn and
interprets only allowlisted data operations over a detached locals snapshot.

The snapshot reads own data descriptors without invoking getters and enforces
depth, entry, node, and string budgets. The interpreter separately caps source
length, AST depth, evaluation steps, logpoint placeholder count, and output.
Calls, constructors, mutations, prototype traversal, inherited access, and
asynchronous syntax fail closed. This separation is intentional even though
the containing worker already executes user code: debugger input must not gain
ambient authority or side effects merely because it arrives during a pause.

Each rejection carries a code from `shared/debuggerExpressionErrors.ts` beside
its English text (`errorCode`, `errorDetail` on watch results and the
condition error). The renderer translates a known code and shows any other
error, such as a native debugger's, as it came; logpoints print the English text.

### JS debugger pause frames

The debug instrumenter puts `__lingua_dbg_at(await __lingua_dbg_yield(line, locals, endLine?, unassigned?, frame?))`
before each top-level statement of the program and of awaitable function
bodies, and a synchronous `__lingua_dbg_reach(line, endLine, owner)` before
every other statement in a statement list: nested blocks, class methods,
generators and plain callbacks. A statement's span ends before its first nested
statement, which reports itself, so an untaken branch or an uncalled function
never reads as run.

Promoted calls can interleave (a plain callback calls them without the added
`await`), so frames are a tree, not a stack. Each awaitable function body opens
with `const __lingua_dbg_f = __lingua_dbg_frame(name, line)`, which enters a
frame under the active one and returns a frozen, empty token for it; the frame
itself stays in the worker, so user code cannot change it. The body passes the
token to its yields, its reach calls (`owner` is 0 for a body without a frame
and 1 for the top level) and `__lingua_dbg_pop(__lingua_dbg_f)`, which leaves
by identity. Any token the worker did not hand out, or one whose call returned,
reads as `<module>`. The yield records the statement as its frame's current
line before any breakpoint check, then hands the active frame back to the
caller, since the frame suspends at the yield's `await`. Every await in a body
with a frame, the yield's, the user's and the one added before a promoted
call, is wrapped in `__lingua_dbg_at(await …, owner)`, which makes that frame
active again when it resumes, so a call it starts next counts it as the
caller. The statement's span is reached after any pause on it resumes; a
reach call records its span and, in a body that owns a frame, moves that
frame's line, so a caller reads the line of the call inside a loop. Pauses run
one at a time: with none waiting, a pause starts at once and reads the locals
as the statement found them; a call that reaches one while another holds
waits for it to resume and then decides again whether its breakpoint or step
still applies. A `paused` message carries the paused frame and its callers newest
first with their current line (and declaration line for functions), ending in
`<module>`, and the sorted lines reached so far. Step over lands on the paused
frame or a caller of it, step out only on a caller, so another call at the same
depth never catches a step while the paused call runs. Once it returns, step
over also lands in the next call one of its callers starts, such as the next
pass of a loop whose body has no yield.

Each function frame also carries `callIndex`: which call of that function its
caller's statement started, counted from 1 and reset when the caller moves to
its next statement, so the renderer can name `quickSort(right)` rather than the
first `quickSort(` on the line. Each frame keeps the statement lines its own
invocation started, and the pause sends the paused frame's set as `frameLines`.
The instrumenter passes each yield, as a fourth argument holding a JSON string
literal (so a statement that does not pause allocates nothing), the body's
`const`, `let` and `class` declarations from that statement on, which have not
run and would throw if read; the pause parses them and sends them as
`unassigned`. Runtimes without call indexes name a caller's call only when the
line calls that function once. The renderer answers
each calling frame's line with what it waits on, the `<module>` line with the
chain of calls not returned, and the paused frame's earlier lines (its
declaration line, then `frameLines` above the pause) with the current value of
the locals they name first.

### Native debugger boundary

Python **Run** still uses the Pyodide worker in both shells. Python **Debug** is
a separate desktop-only path because source stepping needs host CPython and
`pdb`. The renderer loads `runtime/pythonDebuggerBridge.ts` only after an
explicit Debug action, then sends a bounded source snapshot, enabled line
breakpoints, watches, argv, and the optional project capability pair through
the typed preload bridge.

Main owns every authority-bearing decision:

- `ipc/pythonDebugger.ts` resolves the capability only to derive an approved
  project working directory; raw display paths never authorize access;
- the source snapshot is written to a mode-`0600` temporary file, and the
  interpreter is selected from project `.venv`/`venv` before audited `PATH`
  fallbacks;
- subprocesses receive the native runner's filtered environment, run without a
  shell, cap per-command output, and belong to the initiating `WebContents`;
- commands are serialized by `PythonDebugSession`; stop, replacement, renderer
  destruction, synchronization failure, and app quit terminate the whole
  process tree and remove temporary files.

The shared debugger store owns only transient presentation state. Standard
Python breakpoints, locals, source-local call stack, and watches reuse the same
panel and shortcuts as JS/TS. Unlike the detached JS/TS expression interpreter,
Python watches run inside the real debugged process and may have side effects;
the UI discloses that boundary and does not offer conditional breakpoints or
logpoints for Python. The first Python Debug also reuses the native-execution
acknowledgement. The web adapter omits the bridge and disables Debug honestly.

Go **Debug** follows the same renderer contract but uses an owner-bound Delve
DAP adapter in main. `ipc/goDebugger.ts` writes the current buffer and a
minimal `go.mod` into a private temporary directory, resolves `dlv` only from
the filtered Go toolchain environment, starts `dlv dap` on an ephemeral
loopback port, and speaks bounded `Content-Length` framed DAP through
`debugger/dapClient.ts`. The adapter exposes only frames from that temporary
source and tears down Delve, its debuggee process tree, the socket, and the
temporary module on every owner lifecycle. Missing Delve and macOS Developer
Tools permission are explicit recoverable failures. Normal Go Run is unchanged,
and web never receives the preload bridge. The buffer is always staged as
`main.go`, because Go skips or rejects some tab names. The program inherits
Delve's stdout and stderr, so the session reads them and waits briefly for the
last lines at each pause; it never waits for the streams to close, which a
background child can hold open.

Rust **Debug** compiles the bounded current buffer with Rust 2021 debug symbols
inside a private temporary directory, then starts an owner-bound `lldb-dap`
process over stdio. Main resolves `rustc` from the filtered Rust toolchain
environment and resolves `lldb-dap` from an explicit user environment value,
`PATH`, or Xcode through `xcrun --find lldb-dap` on macOS. Compiler output and
DAP frames are bounded independently. Breakpoints reference the preserved
source basename while an explicit safe crate name prevents valid filenames
with hyphens from breaking compilation. Compile failures, missing tools, and
macOS debugserver permission denial remain distinct recoverable responses.
Normal Rust Run is unchanged, and web never receives the preload bridge.

`runtime/nativeDebuggerBridge.ts` owns the shared renderer session lifecycle
for Python, Go, and Rust; runtime wrappers provide only their typed preload
bridge, start request, localization namespace, and telemetry language. Go and
Rust additionally share `debugger/nativeDapSession.ts`, while
`debugger/dapClient.ts` abstracts Delve's TCP transport and LLDB's stdio
transport behind the same bounded framing and request correlation. Timeouts
cover only the adapter's replies: a running program has no limit, and Stop, its
end, or a lost connection finishes the wait. A breakpoint that the adapter
cannot set does not end the session. Native
watches run in the real process and can have side effects, so all three
adapters expose only standard pause breakpoints and retain the UI warning.

The renderer allocates an ephemeral debugger session ID before the start IPC.
Main reserves that ID in an owner-bound preparation registry before capability
authorization, source staging, interpreter/tool discovery, or Rust compilation.
Stop can therefore address a start before a protocol session exists; owner loss
and app shutdown cancel the same preparation, and a duplicate ID is rejected
before another authorization attempt. Python, Delve, rustc, and lldb-dap probes
use the tracked native spawn boundary, so cancellation reaps their process trees.
Once the protocol session is installed, ownership transfers to its runtime map.
Map deletion is record-identity-safe, preventing an older finalizer from deleting
a later session that reuses the same ID. The ID is not persisted and remains
optional on the preload contract for compatible direct callers.

### Execution timeline recording

Record run is separate from the debugger. The JS / TS runner asks
`timelineInstrument.ts` to put `__lingua_rec(line, locals, end?)` before every
statement in every statement list, on the same line, where `end` is the
statement's last own line when it spans several (the debugger's span rule,
stopped before a branch or loop body without braces and before an arrow's
expression body on a later line, which record no step of their own), so the
run rail lights a statement's continuation lines with it and nothing pauses and no
`await` is added; synchronous functions also push and pop a frame, while async
functions and generators record without one because their bodies interleave.
Loop-protection guard statements are not recorded as steps (the protection
still applies), and record runs skip line timing and scope capture, like Debug.
The worker's step buffer keeps line, frames and value previews (bounded, two
levels deep, never calling getters or `toJSON`), never throws into user code,
stops at 5,000
steps or 2 million characters of values (and then
only tracks the current line), marks the step that logged or threw, and posts
one `timeline` message before `done`. `timelineStore` keeps the latest
recording in memory after `sanitizeTimeline` re-applies the caps in the
shell (Free keeps its last 20 steps); a later manual run or
Scratchpad auto-run of the tab drops it. Replay reads the recording and never runs the code again:
`utils/timelineModel.ts` derives depth moves (Over skips deeper calls, Out
leaves the call, both backward too), the other runs of a line, what a line
changed against the next step in the same call, and the lines not reached yet.
Each step also carries `ms`, the run time when it began minus the time the
recorder spent reading locals, and the snapshot carries the time recording
ended; `utils/runTraceModel.ts` turns them into self time per line for the
Console's trace, which also derives loop passes from backward jumps in one call.

While the run goes, both recorders post the steps recorded since their last
post as `timeline-steps` messages, at most every 100 ms (the JS worker also on
a timer, so steps before an `await` arrive while it waits; Python also before
`time.sleep`). A step can gain its console or error mark after it was posted,
such as a line posted as it starts and its print after; each post also carries
those late `marks` for the last step it posted before, and posts them alone
when nothing new was recorded. The runner hands them to `ExecutionContext.onTimeline`, and
`runAndCollect` grows a `live` recording in `timelineStore`, which the final
`timeline` replaces. The Console trace draws it with a dashed projection past
the last step, and `runAndCollect` publishes that step's line to
`liveRunStore` as the run's position (no loops), since record runs take no live
signal. A stopped run drops it;
a run that ends without a timeline (timeout, crash) keeps it as cut short. When
that run ended in an error and its latest step is on the line that threw, that
step gets the error mark; an earlier pass of the line is not marked, since the
steps after the last post never arrived.

Python records through `workers/python-worker-trace-source.ts`. Record run
claims a free `sys.monitoring` tool id for that run only, with LINE,
PY_RETURN and PY_UNWIND events, and frees it before the run's streams are
read, so a normal run is not traced. Code that is not the user's (`<exec>`),
generators, coroutines and lambdas return `DISABLE`, as do the loop-guard
lines the runner adds and the instructions of Pyodide's final-expression
`raise` template, which sit on line 1. A loop header records once, like JS,
so a pass starts in the body. Frames come from walking the stack; a call
number is kept per frame object and dropped when it returns or unwinds.
Module variables come from the AST's binding lines and show only after one of
those lines ran, because Pyodide globals outlive a run. Previews read builtin
values only. The tracer never runs beside the live signal; recorded runs
measured about 10 µs per step.
`resultStore.tabAnswers` keeps each tab's last two published answers (memory
only, capped at 12 tabs) so the editor can mark what moved since the previous run.

### Live run signal

While a run of an editor tab goes, the JS / TS worker and Pyodide post
`live-line` snapshots (`shared/liveRun.ts`, versioned additively): the line
that is running, the time on it and the run time, both on the worker's clock,
and each open loop around it, outermost first, with its pass and, when the
runtime can tell without running it, its total. A worker posts at most one per
50 ms and none in a run shorter than that. A runner instruments only when the
run passes `ExecutionContext.onLive`; it re-checks each snapshot, maps Python
lines back through loop protection, and hands it over. The editor's manual and
auto-runs pass it through `reportLiveRun`, which keeps the latest per tab in
`liveRunStore` and drops it when the run settles. Debug and record runs,
notebook cells and Node, Deno, Bun, Browser preview and Ruby runs post none.

JS / TS: `liveInstrument.ts` puts `__lingua_live(line)` before each statement
that can take time (one with a call, `new`, `await` or `yield`, a loop or a
`throw`), on the same line. Each loop of top-level code and synchronous
functions counts its passes in a local, and inside it nothing calls the worker
on every pass: probes become stores of the line on the state object
`__lingua_t`, and the loop calls `__lingua_pass(id, pass)` only when its pass
reaches the threshold the worker last returned. The worker sizes that stride so
calls come about every 2 ms, growing at most 16x per call, shrinking at once
when passes slow down, capped at 2^24 passes, and a loop's next run starts from
the stride its last run ended on. At a call the snapshot shows the line the
last probe stored, which for a loop with no call is its own header. Loop protection's own counters are closure variables the worker
cannot read, which is why JS keeps its own and Python, which reads frames, does
not. Loops in async functions and generators are not tracked, since they
suspend with the loop open. The worker reads the clock for probes once per
countdown that doubles while they come fast and drops to 1 when they slow
down, and a timer posts while the run awaits.

A loop that calls out (its header or body has a call, `new`, `await`, `yield`
or a nested loop, and every `for…of` and `for…in`, whose iteration can run user
code) is live: its block saves the state, opens it with `__lingua_loop`, writes
its pass and loop variable to the state each pass, and restores the state with
plain stores in `finally`, so the stack drops a loop on its next read without a
call after the loop. Any code that runs mid-pass then reads the exact pass. A live loop calls in at
least every 1024 passes, since a pass can turn slow at any point, and while its
passes are slow (one per call) the probes in its body call `__lingua_live` again
through the state's `slow` flag, so a line that blocks in a builtin still shows
as the running line.
A loop with no call is never opened: nothing else runs during its passes, so it
reports itself, its pass and its loop variable, at its own calls. A getter,
setter, `valueOf` or Proxy trap that runs inside such a loop sees the enclosing
loops only, and its output is tagged with their pass.

A `for` or `while` whose header fits on one line, holds no function, and (for a
`for` that declares with `let` or `const`) whose body creates no closure runs
as chunks: an outer loop that calls the worker and an inner loop that runs the
passes up to the threshold, so the hot inner loop holds no call and V8 keeps
its loop optimizations. `break` and labeled `continue` that leave the loop are
pointed at the chunk loops. V8 stops optimizing the inner loop when the call
comes after it, so the call opens each chunk. A counted loop with no call
(`for (let i = <integer>; i < bound; i++)`, with `<=`, or counting down with `>`
or `>=`, the bound a number literal or a name the program declares only with `const`,
so not even a getter can move it, and no function in the body) narrows its own test to the chunk's end
instead of counting, so a pass does no work beyond loop protection's own
guard; a bound that is not a number runs the loop on its own test with no
calls. The scan that decides all this reads loop protection's guard as no call:
its `Error` is only built to end the run. Other loops count and
compare each pass and call in place.

Measured on the worker handlers (median of warm runs, the method the signal
shipped with): a 3M-pass call-free loop went from +246% to about 0%, a nested
call-free loop from +444% to +40%, a loop calling `Math.sqrt` from +189% to
-11%, a `push` loop from +55% to about -10%; small programs stay at the 2-8%
of the probes outside loops. The first run of new code pays a fixed few
milliseconds while V8 compiles the larger loop, which a run long enough to
show the live signal does not notice.

Python: nothing is traced per line. CPython on Emscripten reads
`Py_EmscriptenSignalBuffer[0]` every 50 eval-breaker checks; a getter there
raises SIGUSR1 every 10 ms, and the handler reads the stack: the line of the
innermost user frame and, for every user frame, the loop-protection counter
(`__lpN`, renamed `__lpN__` so a class body does not mangle it) of each loop
around its line, with a number each run of the loop takes on entry so a loop
entered again does not repeat its passes. A `for` loop's iterable passes
through `__lingua_live_of__` once per loop to read its length when it is a
built-in sized type. `time.sleep` posts its line and length before it blocks. C code
that never reaches the eval breaker, and `await` in top-level async code, are
not sampled until Python runs again; loops loop protection does not see
(one-line loops, multi-line headers) report no pass.

Every console output and answer of a traced run carries `pass`: equal numbers
come from the same pass of the same loops, 0 from outside every loop. The
inline answer column counts passes, not answers, so two calls on one line are
both shown, and a loop line shows its latest pass's answers with the number of
passes.

Each loop also carries the last line of its body (`end`), from the AST in
both runtimes, so the editor never guesses a loop's extent from indentation.
A loop that binds one plain name each pass also sends that name's value
(`binding`): JS copies it into a block slot at the start of each pass and
sends JSON for primitives and small plain arrays and objects of primitives,
never through a getter or `toJSON` (a Proxy's traps can still fire, since a
worker cannot tell a Proxy apart); Python reads the frame and sends `repr`
only for built-in scalars and small containers of them, so a sample never runs
a user `__repr__`. A longer value is not sent rather than cut.

`reportLiveRun` keeps the code the run executes beside each snapshot, since
its line numbers refer to that code and not to the buffer being edited. The
editor mounts the snapshot in four places, each reading `liveRunStore`:
`LiveLineAnswers` (inside the lazy inline answers overlay, which now loads on
the first snapshot too) puts each open loop's pass and variable on its header
and RUNNING on a line that has held the run for 150 ms, hiding that line's own
answer meanwhile; it shows nothing in a narrow editor or on a line edited since
the run started. Answers inside an open loop count passes against its total,
read through a string key so snapshots that only move the line do not
re-render them.
The run meter names the line (out of its polite live region), `PulseRailHost`
adds a beat decoration on it over the held marks, and the Console's waiting row
names it with its code.

### Rich display

The workers always expose the display helpers.
`shared/richDisplay.ts` turns a value into one payload (detected, or forced
with `as`, reusing the auto-table, the scope serializer and the media
validators) and builds `progress` payloads. The JS bridge adds
`lingua.display` with the calling line and `lingua.display.progress`, which
posts a bar only when its whole percent changes or, for a new note, at most
every 50 ms, holding the latest note until the run ends; a run gets 100 bars,
and display text goes through the same value cap as `console.log`. The
runners rebuild every progress payload and drop the payload of one whose id
does not belong to the run, so it cannot redraw another run's row. The Python bootstrap (`python-worker-display.ts`) appends tables,
trees and text to the print buffer, so they keep their order with `print()`,
and edits one buffered entry per bar; images, HTML and charts go through the
`__lingua_emit_*` bridge like `__lingua.image/html/chart`, so they post at
once, without a line. A `display` or `lingua` the user assigned stays theirs
across runs and notebook cells. A progress output carries its bar id in the payload:
`replaceProgressOutput` keeps one output per bar in each runner's stdout and in
the streamed result panel, and the console store redraws that bar's row in
place, keeping its id.

The SQL grid reuses the flag: `components/SqlWorkspace/sqlCellMagic.ts` picks a
link (no credentials or control characters), a 0–1 bar (columns from
`fractionColumns` over the rows the grid shows), a check or a thumbnail (raster
BLOBs by their signature and base64 raster `data:image/` values, up to about
300 KB, the BLOB's base64 used as the data URL as is) for a cell, once per row
object, and the grid draws it with or instead of the text; foreign-key links
keep priority, links open through `openExternal` only on Cmd/Ctrl+click (a
middle click is blocked), and no remote URL loads. `normalizeExternalUrl`
refuses URLs with credentials for every caller.

### Run regions

Run regions split a JS / TS / Python tab at `%%` markers
(`utils/runRegions.ts`: top-level `//` comments found with the magic-comment
line walker, or `#` at column 0 outside triple-quoted strings). A region run
threads `region` through the manual run like Record run: `resolveRunPlan`
drops it under Debug or Record, turns history off and asks for auto-log of bare
expressions (`autoLog: true`, which the Worker JS / TS runners and Python honor), and
`executeTabManually` hands the runner the tab cut after the region's last line,
so line numbers and the regions above stay as they are. The run state, the
console and the result store see a normal run, except that it records no
history and no Compare snapshot; `runRegionStore` keeps the latest region
result, with its rows, in memory for the card, and any other manual or
Scratchpad run of the tab clears it. Monaco's own `Cmd/Ctrl+Enter` (insert line
below) is unbound for every Monaco editor, flag or not (SQL and notebook cells
keep their own commands), so the key reaches the global Run shortcut, whose handler asks
`runtime/regionRun.ts` for the region at the cursor of a focused editor; the
editor binds only `Cmd/Ctrl+Shift+Enter` (run all) as a Monaco action while the
tab has regions and no manual run is in flight.

A region run also sets `askStdin`: the JS worker installs `prompt()` /
`readline()` even with an empty buffer, and a read past the end throws a
private request object (a user `try`/`catch` around the read can catch it); the Python bootstrap swaps the user-namespace `input()`
for one that raises a `BaseException` subclass (so `except Exception` does not
catch it), and a later run without regions gets the stock `input()` back. The
worker posts `stdin-request` with the prompt and line instead of an error; the
runners sanitize it, Python maps the line back past loop protection, and the
card asks for the line, masking the answer when `isMaskedPrompt` sees a secret or an
empty prompt. Masked answers stay in `runRegionStore` with their
index in the stdin stream and the tab Input and code they were placed against, and
`mergeRegionStdin` puts them back into the tab's stdin for each region run, so
they never reach the tab, history, capsules or share links. Any other edit to
that Input or code, or closing the tab, drops them, so one can never shift onto
a plain prompt, and a run fed masked answers skips the scope capture. Python
reads the request from a value the patched `input()` leaves on `sys`, never
from exception text, so a traceback cannot fake one.

## Native runs, project tests and cancellation

### Project-test output chronology

Project tests capture an optional `orderedOutput` transcript in main at the
stdout/stderr callback boundary. The transient renderer transcript follows the
same event order and ignores messages from other or completed runs. Live and final
UI show this transcript once rather than regrouping it by pipe. Its order means
*observed capture order*, never a causal ordering guarantee between OS pipes.

The transcript is bounded by the sum of the two existing capture budgets (256 Ki
UTF-16 units per pipe); truncation is explicit, irreversible for that run, and
never splits a surrogate pair. Per-pipe clipping is also marked before live IPC
publication, so a single noisy pipe cannot silently stop the transcript.
Separate stdout/stderr remain in the IPC result
for compatibility. Legacy or non-streamed replies without a transcript retain
explicitly labeled separate buffers; the UI does not invent interleaving.

### Native Node preparation cancellation

Node's renderer adapter claims a transient identity before awaiting TypeScript
transpilation. Stop revokes it immediately, even before a native child exists.
After compilation settles, only the current identity may send code over IPC or
install its child cancellation callback. A late compiler result or rejection from
a stopped run becomes `stopped` and cannot replace the next child's Stop owner.
This supplements the manual-session publication guards; suppressing output alone
would still allow the cancelled code's filesystem/network side effects.

The main Node, Ruby, Deno and Bun backends reserve run identities before runtime
detection, version-file selection, cwd resolution or staging. A duplicate live identity is rejected rather than replacing
its Stop owner. Cancellation during preparation returns `stopped`; the shared
native spawn boundary refuses already-aborted signals before creating a child.
Their version probes use that same boundary with the preparation signal, a five-second
parent-owned timeout, bounded output and process-group termination. Stop, owner loss
and app shutdown therefore cancel both a hung wrapper and its descendants rather
than merely ignoring a late detector result. Standalone capability refreshes use
the same bounded supervisor without acquiring execution authority.
Settings availability checks, missing-toolchain Retry actions and the Go/Rust
Detect again action pass only
toolchain-discovery environment keys to IPC; explicit Run alone forwards the
full user/project/tab environment and records project-scope usage. A failed
version check (timeout, permission error or nonzero result) is a retryable
error, not evidence that the binary is absent or a reason to offer installation.
Go and Rust resolve their binary in main (`src/main/runners/toolchainBinary.ts`):
the binary the user chose, then the bare command on `PATH`, then existing
executables in the usual install folders. The first candidate that answers its
version probe runs the compile, with its folder put first on `PATH`; the result
is `missing` only when no candidate exists, and a missing result carries the
folders searched, home-relative, never the account path. `go:choose-binary` and
`rust:choose-binary` take no arguments: main opens the file dialog, accepts only
an absolute executable regular file named `go`/`rustc` outside credential and
app-data folders that answers its version, and keeps the path in
`<userData>/toolchain-binaries.json` (mode 0600). Detect results never return the
absolute binary path to the renderer.
Staged files and identity registrations are cleaned in `finally`, including cancelled
runs. This complements the renderer fence after IPC has crossed into main.

### Project test preparation ownership

Renderer detection belongs to the latest request, including repeated detection
of the same project. An older request finishing Stop or discovery cannot rebind
the Tests panel, replace the selected runner, or clear a newer run's Stop owner,
and a switch whose project is no longer the open one stops there. Rebinding
stops an active run first, so no run outlives its Stop control.

Project-test IPC reserves cancellation by sender, root capability and run identity
before awaiting root authorization. Stop revokes only that sender's matching
request immediately; root validation still runs, and execution never begins before
a valid capability resolves. Sender destruction and completed requests invalidate
output callbacks and remove lifecycle listeners.

The execution backend reserves the canonical root and run identity before framework
discovery. Preparing runs therefore participate in the existing single-suite-per-root
rule. Disposal cancels preparation, and a late finalizer removes only its own
controller, never a replacement run's registration.

### Native run resource lifecycle

Node, Ruby, Deno and Bun register preparation controllers with their originating
WebContents before asynchronous discovery, including requests without a run ID.
One destruction listener per owner cancels its requests and force-terminates only
its tracked processes, including a child already waiting for graceful Stop.
On POSIX, ordinary user Stop keeps the existing TERM-to-KILL grace period; disappearing
owners cannot observe or resume a graceful exit and use immediate tree termination.
If a stopped or timed-out parent closes before escalation, both native supervisors
force-stop its remaining process group before releasing ownership. Descendants
with independent pipes may outlive the parent and ignore TERM; parent close alone
is not evidence of tree exit. Normal successful completion does not terminate
background descendants. Deliberately detached descendants are outside the POSIX
process-group boundary; this is lifecycle cleanup, not a process sandbox.
Python and native DAP debug sessions likewise finish pending tree termination
when their parent exits before escalation. A failed Delve startup (timeout, early
exit or refused DAP connection) has no session owner and force-cleans its tree
immediately, preserving the original startup diagnostic.
A native DAP session reserves startup before awaiting its adapter. Stop aborts
Delve address discovery and TCP connection, rejects late adapter resources before
initialization, and prevents later handshake steps or events. LLDB observes child
spawn failure before handing off its stdio transport. Terminal handshake failures
close the transport and force-clean the child; closed transports discard buffered
events and settle pending requests. Before that session exists, the shared debugger
preparation registry owns the renderer-provided identity across authorization,
staging, probes, and Rust compilation, and transfers it exactly once into the
runtime session map.
Debugger staging is likewise allocated synchronously and registered with the
preparation owner before awaiting path canonicalization or writing private source.
This closes the gap where shutdown could finish while an asynchronous allocation
was still pending.

The native process registry tracks the shared spawn boundary (also used by Rust and
project tests) and the Deno/Bun launcher until close/error. Main shutdown cancels
preparation and explicitly force-terminates remaining tracked trees because Electron
may exit before an escalation timer fires. Settled runs release process entries and
owner listeners. JavaScript and native dependency installs register with the same
registry, so shutdown also terminates their detached process groups. A Stop or
timeout settles shortly after the direct child exits even when a descendant that
escaped the tree kill still holds stdout or stderr; the pipes are destroyed rather
than awaited. Output is decoded with a streaming UTF-8 decoder so a character split
across chunks is not replaced.

Per-window ownership ends with the document, not only the `WebContents`: a reload
(the default View menu) or a renderer crash keeps the same `WebContents`, so native
runs, project tests, debugger sessions, project terminals and HTTP streams also
dispose on a committed main-frame navigation and on `render-process-gone`
(`src/main/runners/ownerReset.ts`). Node and Ruby Stop requests are
accepted only from the window that started the run.

On Windows a bare command name is resolved against the spawn cwd before `PATH`,
so the Node and Ruby runners and the Go, Cargo and Bundler installs spawn an
absolute path found on an absolute `PATH` entry, and `.cmd`/`.bat` shims such as
Bundler's run through the allow-listed `COMSPEC`. A tool that is not found reports
a missing binary instead of falling back to the bare name.

Shutdown cleanup runs on `will-quit`, after every window has
closed, so a quit cancelled from the unsaved-changes prompt leaves active runs,
debuggers, terminals and language servers untouched. This does not extend
runtime permissions.
Native Node, Ruby, Deno, Bun, Go and Rust staging directories are created and
registered in one synchronous turn. Ordinary completion removes each directory
asynchronously; `will-quit` synchronously removes any still registered source
or compiled artifacts after terminating tracked children. Only paths created by
the staging helper are eligible, so unrelated temporary files are untouched.
Removal can still fail when the OS denies it or another process holds a file;
that failure is best effort rather than a cross-restart cleanup guarantee.

On Windows, either termination stage invokes `taskkill /T /F` before directly
killing the parent. [Node emulates SIGTERM as unconditional termination](https://nodejs.org/download/release/v24.11.0/docs/api/process.html#signal-events);
a parent-first kill can lose the ancestry needed to terminate descendants. A
failed taskkill falls back to the direct child. Hosted Windows acceptance includes
real Node parent/grandchild processes for owner loss, Stop-then-owner-loss and
shutdown, in addition to the platform-seam contract tests.

### Rust pipeline cancellation

Rust keeps one transient run identity and owner-bound abort controller from
before toolchain detection through directory allocation, source staging,
compilation and native execution. The optional final `rust:run` argument keeps
existing source/env/messages callers compatible; `rust:stop` only accepts the
owning window's live identity. The browser bridge reports no native run to stop.
Duplicate live identities are rejected, and every async preparation boundary
checks cancellation before starting the next effect. The renderer resolves Stop
immediately and ignores late replies, including errors and cleanup from older runs.

Detection, compilation and execution reuse the native subprocess supervisor:
5-second probe, 60-second compile, 30-second binary limit, POSIX process groups,
and Windows tree-first termination. Window destruction and application shutdown
also cancel the compiler, not just the final binary. Rust edition is derived from
the detected `rustc` version (`2024` on 1.85+, `2021` fallback); environment
allowlisting and output limits are unchanged. Timeout metadata identifies the
actual phase budget; Rust does not suggest changing unrelated runtime settings.
Temporary-directory cleanup is awaited after subprocess completion during normal
Stop. Shutdown retries tracked temporary-directory cleanup synchronously;
filesystem failures remain best-effort, not a persistence guarantee.

### Go compiler-to-worker cancellation

Go remains a hybrid runtime: the host Go toolchain compiles to WASM, and a
classic worker executes the transferred typed buffer. One transient renderer
run identity owns both phases. Stop resolves immediately, asks main to cancel
that identity and terminates only its own worker. A late compiler response,
worker message or error cannot create a worker or finalize a newer run.

Main owns the requesting window's compile before version/GOROOT detection and
checks cancellation after directory allocation, source/module writes, compilation,
artifact sizing and reads. All toolchain processes use the shared supervisor,
including owner loss and shutdown. Existing 5-second probe and 30-second compile
budgets remain; compile timeout is distinct from the worker's configurable
execution deadline. `GOTOOLCHAIN` is `local` unless the user's environment
variables set it; naming a version (`go1.24.5`) gives the probe 120 seconds, since
that command may download the toolchain. `go:detect` and passive availability
checks drop it, so a download only starts inside a cancellable compile. The environment allowlist, runner-owned `GOOS`/`GOARCH` overrides, temporary `go.mod` version derived from the detected
Go toolchain, WASM size limit, Go runtime lookup order and zero-copy worker transfer
remain.
The optional final compile argument and additive result metadata preserve existing
callers; the browser stop stub does not gain host execution authority.

Desktop LSP startup may carry an optional RootId. Main resolves it through project capabilities, starts the server at the authorized (symlink-preserving) root, and replaces the server context when the authorized project changes. Editor traffic for documents outside that root is dropped, every request carries a 30 second deadline, and a launcher disposed mid-startup never spawns its server. Definition/reference destinations reuse the capability resolver and never authorize an arbitrary server URI. See [project navigation](LSP_PROJECT_NAVIGATION.md).

CLI regression suites are independent v1 artifacts with complete Capsule baselines. Current-file target resolution uses canonical in-root regular files; code execution itself is not sandboxed. Import/export/preview stay inert.

## SQL engines and database connections

### DuckDB engine lifecycle

`src/renderer/runtime/duckdbClient.ts` retains SQL execution, persistence
selection, and the production DuckDB factory. Its cached engine and teardown
ordering belong to `duckdbEngineLifecycle.ts`. Reconnect and page teardown are
transitions: the next engine cannot instantiate until the previous generation
has terminated. Clearing persisted SQL data also waits for both OPFS artifacts
to be removed before reopening the database. A late factory rejection can only
evict its own generation, never a newer one. Failed best-effort checkpoints do
not prevent termination; failed generations remain retryable without changing
the public SQL client API or persisted workspace data.

Persistent startup belongs to duckdbPersistence.ts. With a nonempty database
and an absent or empty WAL, it registers only the two active OPFS handles
before opening, database first. It rechecks the WAL after acquiring the
database; a WAL with content keeps automatic recovery. Fresh/empty databases
and existing nonempty WALs retain automatic handling. Nothing is truncated or
deleted to obtain access. An inspection, registration or open failure kills
that worker before one fresh in-memory fallback is created, so failed startup does not
reuse a worker holding partial handles. The same verified WASM asset is kept alive until that
fallback has instantiated. Releasing while startup is pending still waits for
the shared factory, then terminates it before allowing another generation;
cancelling one query does not cancel initialization shared with other queries.

### Native Local SQL engine

Desktop builds ship `@duckdb/node-api` for their platform and run Local SQL
natively unless Settings → SQL workspace → Local engine is `wasm`
(`sqlWorkspaceLocalEngine`, `native` by default). Packaging keeps only the
target's binding package, unpacks it from app.asar, and on macOS
`scripts/electron-builder-after-pack.mjs` thins the universal library to the
packaged architecture before signing. `duckdbClient`'s production factory asks
`window.lingua.sqlLocal.status()` and opens `duckdbNativeEngine.ts`, a
`DuckDbEngineHandle` over the `sql-local:*` channels; a missing binding or a
failed start falls back to DuckDB-WASM, and the web build never has the
bridge. The Rust shell can also answer `database-busy`, when a stopped
statement still holds the saved database: that one never falls back, because
WASM would show an empty database. The run fails with the reason, the Explorer
shows the database as busy, and the next open that works reloads the catalog.
Main (`src/main/ipc/sqlLocal.ts`, `src/main/sqlLocal/service.ts`)
parses every argument, stamps the sending window as owner, decides every path
under `userData/sql-local` and forks `src/main/sqlLocal/localEntry.ts`
(bundled to `.vite/build/sqlLocal.js` by `vite.sqllocal.config.mts`) as one
`Lingua local SQL` utility process per window, started on that window's first
request and stopped when it reloads, navigates or closes, separate from the
remote SQL host so neither restart drops the other's sessions. Main decides
which window holds the persisted database file. The process starts with a
minimal environment and its own HOME. Each window gets one DuckDB instance
whose files and spill folders are the only paths SQL may touch:
`allowed_directories`, `enable_external_access=false` and
`lock_configuration=true` run before any SQL, so `SET` of DuckDB options is
refused on this engine. Rows are converted in the process to what DuckDB-WASM's
Arrow rows become and capped by the shared window in
`src/shared/sqlResultRows.ts`, so both engines show the same results
(`tests/integration/duckdbBackendParity.test.ts`). Registered files are named
by absolute path (`DuckDbEngineHandle.filePath`). The same supervisor package
runs each window's process (`src/main/sqlLocalProcess.ts`). A streamed result
is one `rows` stream pulled a batch at a time; main hands the renderer an id
for it and closes it when a new statement runs on the connection, the
connection closes or the window goes. A forced restart for a statement that
ignored Cancel kills only that window's process, and so does a native crash:
`scripts/smoke-sql-local-crash.mjs` kills the engine with SIGABRT and with
SIGSEGV during a query and checks that the window stays. See
`docs/SQL_LOCAL_NATIVE_ADR.md`.

### SQL runs, cancel and the row window

`useSqlRunner` resolves a run into statements with the shared splitter
(`src/shared/sqlStatements.ts`) and hands them to `executeSqlScript`, which
opens one connection, runs them in order and stops at the first one that does
not return a result. A single statement streams through
`connection.send(sql, true)`: `readResultStream` reads Arrow batches until the
`MAX_RESULT_ROWS` window fills, peeks one batch more, and calls
`cancelSent()` when there is more, so the total is a lower bound
(`rowCountIsLowerBound`). Cancel is cooperative, and a timeout takes the
same path: the abort signal or the timer calls `cancelSent()` and waits
`CANCEL_SETTLE_MS` for the statement to settle;
past that the outcome carries `stillRunning`, the client skips the
checkpoint and does not await the close (a busy worker answers neither), and
the panel offers `restartDuckDbEngine`, which terminates the worker without a
checkpoint. Explain uses `EXPLAIN (ANALYZE, FORMAT JSON)` only when DuckDB's
`json_serialize_sql` sees exactly one SELECT and `isReadOnlySqlStatement`
holds, since ANALYZE executes the statement. The splitter follows DuckDB's
lexer (`$` and non-ASCII continue identifiers, `--` ends at `\r` or `\n`) so
a statement cannot hide behind a quote DuckDB does not see. History masks
credential-bearing string literals with `redactSqlSecrets` before keeping SQL;
for a MySQL or ClickHouse run it finds literals by that server's quoting
rules, and an unclosed literal masks the rest of the text.

Instant SQL (`sqlWorkspaceInstantPreview`, on by default) samples the statement under the cursor on Local only. The
editor computes the target with `planInstantPreview`
(`src/shared/sqlCtePreview.ts`): a token scanner finds the WITH chain, because
DuckDB's serialized AST has no CTE positions, and the sampled SQL is the chain
up to the CTE under the cursor plus `SELECT * FROM <cte> LIMIT 1000`, or the
statement wrapped in `SELECT * FROM (…) LIMIT 1000`. It reaches the preview
through `instantSqlChannel.ts`, so typing does not re-render the panel.
`planInstantPreview` produces no SQL for a statement `isReadOnlySqlStatement`
rejects or that names a side-effect function, and `runInstantPreview` runs the
sampled SQL only after `json_serialize_sql` parses it as one SELECT. `instantAstBlockReason`
then walks that parse and fails closed: side-effect functions by their
normalized name (logging and checkpoints included), a remote URL anywhere in a
function's arguments or options or in any table reference (catalog, schema and
table are joined back, as a replacement scan does), a table function outside
the built-in readers, generators and `duckdb_*`/`pragma_*` metadata, a computed
path, and a replacement scan of a format that autoloads an extension block the
run, since text checks miss quoted names and concatenated URLs. The check and the sample of a preview share one 3 s
budget through `executeQuery` and an
abort signal, so a newer edit or a Run cancels it like Cancel does;
`runOnConnection` sends nothing once the signal has aborted. It never runs
while a Run or an import is in flight, a sample DuckDB did not stop
(`stillRunning`) pauses previews until the next Run, and the result is never
persisted.

The expression breakdown (`src/shared/sqlExprBreakdown.ts`,
`runtime/sqlExprBreakdown.ts`) reuses the parse the preview already fetched, so
no query runs until a header is clicked. It finds the previewed SELECT in that
parse, keeps its select list and adds each sub-expression as an extra column,
so ORDER BY, LIMIT and lateral aliases still bind, then turns the tree back
into SQL with `json_deserialize_sql`. Locations are the operator's start, not a
range, so labels also come from DuckDB. Counts and narrowed rows run through
`runInstantPreview`, which parses and gates the generated SQL again. `u64`
locations are normalized in the raw JSON (`parseSerializedSql`), since
`JSON.parse` would round them into values the deserializer refuses. Aggregates
stay leaves because their arguments do not bind on their own under GROUP BY,
and GROUP BY ALL keeps only the root, since an extra operand would regroup the
rows. When a part still cannot run alone, the breakdown retries with the root.
Its rebuild and its counts each get their own 3 s, and a newer sample in flight
cancels them. Each part repeats its expression in the select list and planning
time grows much faster than that text (200 chained terms plan for about 7 s,
which `cancelSent` cannot interrupt), so the tree also stops at a weight budget.
A constant `JSON.parse` would round means no breakdown, since the rebuilt SQL
would differ. The check query also lists the user's functions from
`duckdb_functions()`, and the gate blocks them: a macro's body is out of sight.

With `keepCursor`, a windowed single statement keeps its stream instead of
cancelling it: the outcome carries a `SqlResultCursor` over the rows left in
the last batch, the peeked batch and the rest of the stream, and the
connection stays open until the cursor is drained or closed (closing it
cancels, checkpoints and closes). DuckDB invalidates a stream when the next
query runs on its connection, so only the last statement of a script keeps
one, and `useSqlRunner` holds one cursor at a time: a new run, an engine
restart or the session cap (`sessionRowCap`, 100,000 rows or four million
cells, plus 256 MiB of JSON) closes it. A read that fails throws instead of
ending the stream, so a partial result never passes for a whole one. Arrow
LIST and STRUCT cells become arrays and objects through their `toJSON` before
they reach the grid.

Full-result export runs in `duckdbExport.ts`. CSV, TSV, JSON, NDJSON and
Parquet go through `COPY (sql) TO` into a virtual file registered with
`registerEmptyFileBuffer` and read back with `copyFileToBuffer`, then
dropped; Markdown, SQL INSERT and XLSX read rows through the same cursor up to
a cap and use the app's writers (`sqlXlsx.ts` zips the sheet with `fflate`,
loaded on demand). Foreign keys for tables opened from the Explorer come from
`duckdb_constraints()` in `sqlForeignKeys.ts`, single-column keys only.

An import into an existing table runs the plan from `src/shared/sqlImportPlan.ts`:
`INSERT INTO … SELECT CAST(…)` between `BEGIN TRANSACTION` and `COMMIT`, with
a `ROLLBACK` when any row fails.

The SQL editor does not give Monaco its text as a controlled prop: the wrapper
syncs that prop in a passive effect, so a render that lags a keystroke would
replay older text over newer. `SqlMonacoEditor` replaces the model only for
external changes and ignores renders of text it emitted, and `SqlQueryEditor`
ignores its own auto-save coming back from the store. Run reads the latest
draft from a ref, ahead of the render. Changing queries resets the model's undo
history and repaints its Run glyphs, even when the two queries have identical text
(Save As, Duplicate), which keep the cursor and scroll; a same-document render keeps
its undo history.

### Database connections and the SQL host

Saved Postgres, MySQL, SQL Server, ClickHouse, SQLite, Turso (libSQL), Neon
and Cloudflare D1 connections run outside the renderer on desktop. Main forks `src/main/sqlHost/hostEntry.ts` (bundled to
`.vite/build/sqlHost.js` by `vite.sqlhost.config.mts`, with `pg`, `pg-cursor`,
`pg-native`, `mysql2`, `ssh2`, `tedious` and `@clickhouse/client` left
external) as the `Lingua SQL host` utility process, supervised by `createHost`
from `@electron-stagewright/host-supervisor` with `utilityProcessTransport` and
`onExit: 'on-demand'` (`src/main/sqlHostProcess.ts`): a call pending when the
host exits fails, and the next call starts a new host once the old one has
exited or five seconds have passed. A forced restart is `host.kill()`. A
failure throws `SqlHostError`, whose detail (a step, a fix, a host key, an edit
failure, or Local's `engine-gone` code) crosses as the error's `data` and is
rebuilt in main by `errors.revive` (`src/main/sqlHost/hostError.ts`). Cancel
aborts the call with `abortGraceMs`: the call settles with the engine's own
answer, an engine that cannot stop the statement answers `restart`, and a host
that does not settle within the grace fails it with `HOST_ABORT_UNSETTLED`;
both restart the host. The grace is three seconds for a SQLite file, whose
statement blocks the host, and thirty for every other engine, libSQL and D1
included: an HTTP engine answers at once, and a server may roll back before
the statement stops. Main answers a cancel or timeout after three seconds
either way, so the tab is free while the host waits out the grace; the next
statement on that connection queues behind the stopping one, and a result it
still returns is closed. Local SQL keeps Cancel as an operation, because the renderer decides when to force a restart there. The host
starts without the `PG*` and `MYSQL_*` environment variables, and Postgres
never falls back to a `.pgpass` file, so a driver can only use the password
main gives it. The host holds one session per connection and serializes the
requests on it.

A result may carry `phases`, the milliseconds of plan, execute and fetch for
that statement (`runClock` in `src/shared/sqlDriver.ts`). Execute is the time
from sending the statement to its first row or result header (a driver that
opens a read-only transaction first stamps `sentAt`), fetch the time to
read the first page, and plan the time a driver spends preparing apart from
running: only SQLite reports it, around `prepare`. A driver that has read every
row before `run` returns (`wholeRows`: the HTTP engines, a run that lifts read-only, a SQL
Server plan) marks its rows `buffered`, and a statement without a result set
has no fetch. A split of fewer than two phases, or whose phases all round to
0 ms, is dropped, so the result shows its total only. Local
SQL measures execute and fetch around a streamed statement in
`runOnConnection`, on both engines.

Main owns everything the host must not decide. `sqlConnectionCatalog.ts`
keeps the catalog in `userData/sql-connections.json` (mode 0600, written
atomically, never a password). Passwords live in the secret store under the
`db.` namespace, which the `secrets:*` channels refuse, or in main's memory
for connections that ask each session and for a keychain connection's typed
password until its first sign-in; they reach the host per run and never
the renderer. A saved password belongs to its target: saving a connection
with another engine, host, port, database, user, file, TLS mode, SSH tunnel or D1 account or database ID
without typing the password again deletes the stored one. `sqlDbService.ts` re-checks
the Free quota against the verified license tier inside the catalog's
serialized write, caps session-only connections, resolves the host name and
passes the pinned address with the host name for TLS identity and SNI,
refuses `verify-ca` without a CA file (except on SQL Server in Electron, whose `tedious` driver
always checks the name; `rust/desktop` uses `PinnedTls` and requires a CA file on SQL Server too)
and half a client certificate before the lookup, the
keychain read and the tunnel (`sslProblem` in `src/shared/sqlConnections.ts`,
which the form shares and `check_settings` in `rust/desktop/src/sql_http_tls.rs`
mirrors, there too before the lookup and the keychain read),
refuses a SQLite or certificate file on a network share or in a protected
folder (checked as given and after resolving symlinks), estimates only a single query or DML statement
(EXPLAIN inside a transaction that is always rolled back; SHOWPLAN on SQL
Server and `EXPLAIN ESTIMATE` under `readonly = 2` on ClickHouse), and refuses
a write to a production connection without the typed connection name
(`runGuard` in `src/shared/sqlRunGuard.ts`, through `isWriteSqlStatementOn`); that confirm is a guard against mistakes, since a
renderer that knows the name can pass it. The nineteen `sql-db:*` channels in
`ipc/sqlDb.ts` validate every argument and scope runs to the calling window. Fetching a closed run, or one owned by another window, returns an error instead of an empty end of result.

SSH tunnels (`sqlHost/tunnel.ts`) sign in to the bastion with a password, a
key and its passphrase, or the agent, through up to three jump hosts that sign
in with the key or the agent. The agent is `SSH_AUTH_SOCK` as main sees it on
macOS and Linux, and the Windows OpenSSH agent pipe
(`\\.\pipe\openssh-ssh-agent`) on Windows; Pageant is not supported. Main
resolves and checks only the first hop, since the bastion resolves the database
host, and sends each hop's trusted keys: those `~/.ssh/known_hosts` lists and
those the user trusted in Lingua (`userData/sql-ssh-host-keys.json`, mode 0600).
A key is refused when it is revoked or when the hop has known keys and none
matches, and the handshake asks only for the known key types. An unknown key
comes back with its fingerprint, and `sql-db:trust-host-key`
trusts only the key that hop presented in its last failed sign-in. The tunnel
hands each driver connection its own forwarded channel through a socket-shaped
stream, so no local port exists for another process to reach. Tunnels are
shared by identical configs and close with their last session or when the SSH
connection drops; a session whose connection drops is let go, so the next
request connects again. `sqlSsh/` reads `~/.ssh` in main, the one exception to the
protected credentials folders: a tunnel key inside `~/.ssh` (checked as given
and after resolving symlinks) must be picked in the file dialog, named by
`IdentityFile` in the ssh config, or already saved with the connection; a key
outside the protected folders needs none of that. `known_hosts` lines marked `@cert-authority`, and `Include` and `Match`
in the ssh config, are skipped. The SSH secret is kept under `db.<id>.ssh`; a
changed bastion host or port, user, sign-in method, key or jump chain forgets
it, and any change to the tunnel forgets the database password. `sql-db:ssh-info` returns what
`~/.ssh/config` says about an alias and how many keys the agent holds, never a
file's content. Confirm every write applies the production typed confirm to
any connection, and Allow private host off refuses a private first address.

Imports (`sqlImport/`) read only a file the user picked in a native dialog,
capped at 4 MiB and refused in a protected folder (inside an app-data folder,
only the client's own connection files, `sqlImport/clientFiles.ts`, checked as
given and after symlinks), plus the file beside it that
completes it: TablePlus' `ConnectionGroups.plist` and DataGrip's
`dataSources.local.xml`. Each parser maps hosts, ports, databases, users,
groups, environments, SSL and SSH settings and drops every password, including
one embedded in a URL; DBeaver's credentials file and other apps' keychain
entries are never opened. `sql-db:import-env` reads the `.env` files at the
open project's root through its `rootId` capability, up to 256 KiB each. An
import lists at most 500 connections and counts the rest as left out.
Candidates go back to the
renderer, which saves the ones the user keeps through `sql-db:save`, so the
quota and every check of a save apply; main passes on only drafts its own
parser accepts, so a URL form that hides a password in the host or a JDBC
`;password=` property never reaches the renderer. The parsers scan with
indexOf and bounded patterns, so no file makes them quadratic. A `~/.ssh` key
an imported tunnel names is allowed only when that exact tunnel (bastion, port,
user, key and jumps) is saved, and only until the next import. `sql-db:export` writes the
catalog as drafts (no ids, timestamps or secrets) to a file the user names,
with mode 0600, also when it overwrites a file, and refuses a symlink. A password or SSH secret
asked at connect time for a keychain connection moves to the secret store
after its first successful sign-in, and a save that keeps it (a new group, a
new name) does not cancel that; until then a refusal forgets it, as for
ask-each-session connections. Secret writes for one connection go through one
queue, and the move stores only the value that signed in and only while the
catalog still points the connection at that target, so a concurrent edit cannot
bind it to another host.

Staged row edits (`src/shared/sqlRowEdits.ts`) cross IPC
as a structured change set, never as SQL: `sql-db:apply-edits` takes the
schema, the table and keyed values, at most 1,000 changes, 1,048,576 characters per value and 16 Mi characters in all.
Main refuses a read-only or production connection and, with Confirm every
write, a commit without the typed name; it reads the table's columns and
primary key through the host's own introspection, rejects a key or column the
table does not have, a key whose type does not reach the grid exactly
(`rowEditRefusal`), a MySQL table whose engine has no transactions, text for a
binary column and an empty value for a number or date, and builds the
statements itself with bound parameters. Each update and delete also carries
the values it read (`original`), and main compares the types whose text finds
them exactly; the rest fall back to the key.
The host runs them in one transaction on a session of its own
(`<connectionId>#edits`, dropped with the connection), and every statement must
report exactly one affected row or the whole transaction rolls back. SQL Server
reads `@@ROWCOUNT`, since the request's total also holds what triggers wrote,
and MySQL adds `STRICT_ALL_TABLES` to the session. The
server bounds lock waits to 10 s and each statement, and the host the whole
transaction, below the 120 s main waits, so an edit another session blocks
rolls back instead of committing after main reported a failure. Local
tables follow the same shape in the renderer (`runtime/sqlLocalEdits.ts`): a
table without a primary key is keyed by DuckDB's `rowid`, which the Explorer's
preview reads (`SELECT rowid, *`), and `runEditTransaction` keeps one DuckDB
connection for `BEGIN`, the statements and `COMMIT`, then checkpoints.

SQL Server runs through `tedious` (`sqlHost/sqlserver.ts`), imported on the
first SQL Server connection because it loads the Azure SDK; packaging leaves
out that SDK's browser build. Its connector hands tedious the socket to the
pinned address or the tunnel channel, so DNS pinning and tunnels work as for
the other engines. Explain arrives as `EXPLAIN …`, which T-SQL has no use for,
and becomes `SET SHOWPLAN_ALL` around the statement, which also gives the
production row estimate. ClickHouse runs over its HTTP interface through
`@clickhouse/client` (`sqlHost/clickhouse.ts`) with one agent whose sockets go
to the pinned address or through the tunnel, wrapped in TLS when the
connection uses it. Statements that return rows stream as
`JSONCompactEachRowWithNamesAndTypes`; the rest run as commands that report
written rows. Closing or cancelling a result drops its HTTP request, which ends
a reading query (`cancel_http_readonly_queries_on_client_close`), and Cancel
also sends `KILL QUERY` with its own 5 s deadline, since KILL can wait on a
query blocked writing to a paused client. Under `prefer` either engine falls
back to a plain session only when the server says so (tedious' did not
negotiate encryption, an HTTP reply to the TLS hello), never on a reset, and
Test connection then reports TLS as skipped. Staged edits bind `@p1`… on SQL
Server; ClickHouse never takes them (`ROW_EDIT_ENGINES`).

Turso (libSQL), Neon and D1 are HTTP engines: their clients are Lingua's own,
in `src/shared/sqlHttp/` (no driver package), over one injected transport, so
the desktop SQL host and the browser run the same code. libSQL speaks Hrana's
`/v2/pipeline`; each run is its own stream closed in the same request, and a
read-only run first asks the server whether SQLite calls the statement
read-only (`describe`), then runs it between `BEGIN` and `ROLLBACK`. Neon
answers SQL over HTTP on its API host next to the database host
(`api.<region>.neon.tech`, as `httpEndpoint` names it); only `*.neon.tech`
hosts are accepted, so a password never goes to another host, and every
read-only run is a batch with `Neon-Batch-Read-Only`, which the server
enforces. D1 goes to Cloudflare's REST API (`/raw`), which has no read-only
mode and runs every statement in the text, so `isWriteSqlStatementOn('d1', …)`
counts only one `SELECT`, `WITH` or `VALUES` statement with no write as a
read, and a read-only D1 connection runs nothing else without the typed name,
as SQL Server does. On desktop, `sqlHost/httpEngines.ts` makes every socket to
the address main resolved and pinned (for D1, `api.cloudflare.com`; for Neon,
its API host, with the database host carried in the connection string), with
the host name for SNI, the certificate check and the `Host` header, and
refuses a request to any other origin; libSQL with TLS off is refused at a public address, so a token never crosses the internet in clear. An HTTP request carries no session, so
nothing carries from one run to the next: `BEGIN` in one run does not open a
transaction for the next. A response over 64 MB is refused before it is parsed,
since these engines send a whole result at once. Staged edits run in one
transaction: libSQL keeps one stream open by its baton, checks each change's
row count and then commits or rolls back on the same baton; Neon sends one
batch in which each change is `WITH changed AS (… RETURNING 1)` with a cast
that fails unless it touched one row, plus a last check that fails a
transaction past its budget. D1 takes no staged edits. Cancel aborts the
request.

Read-only is enforced by the server, per run, not only by the classifier:
on a read-only connection every Postgres run opens its own `BEGIN READ ONLY`
transaction and every MySQL run sets `SET SESSION TRANSACTION READ ONLY` and
opens `START TRANSACTION READ ONLY`, both rolled back when the run closes, so
a statement that changes the session default cannot make the next run
writable. SQLite opens the file read-only. A confirmed write runs read-write
for that run only: one extended-protocol statement in its own transaction on
Postgres, the session switched for the statement on MySQL (the next run sets
read-only again), and its own handle on SQLite. SQL Server has no read-only
transaction and runs a whole batch without semicolons, so main classifies its
batches with `isSqlServerReadBatch`, which fails closed: only one `SELECT` or
`WITH` query with no statement keyword outside strings, `[names]` and comments
counts as a read, and anything else needs the typed name on a read-only,
production or Confirm every write connection. A proven read on a read-only
connection still runs inside a transaction that is always rolled back, and ClickHouse runs with `readonly = 2`, which its
server enforces. libSQL checks `describe` and rolls back, Neon runs a `Neon-Batch-Read-Only` batch, and D1, like SQL Server, relies on proven reads (see above); on the SQLite family the classifier reads text by SQLite's rules (block comments do not nest, no dollar or E'' strings), so a Postgres-shaped token cannot hide a statement. MySQL and ClickHouse get their own reading too: on MySQL `#` comments, `-- ` only before a space, control character or the end, block comments that do not nest, and `"…"` strings, all checked under each sql_mode reading of the quotes (default, ANSI_QUOTES, NO_BACKSLASH_ESCAPES); on ClickHouse nested block comments, `$tag$` heredocs and backslash escapes in every quote. Unclosed text or more than one statement counts as a write, and on MySQL so do locking reads, `:=` and named locks. A MySQL `READ ONLY` transaction does not stop `SELECT … INTO OUTFILE`; only the FILE privilege and `secure_file_priv` do. A role that can only read is still the only hard guarantee. SQLite connections deny `ATTACH`, which also blocks
`VACUUM INTO`, so a query cannot reach a file main did not check.

A result comes back like Local's: a first window under the same row and byte
caps, then pages read by run id through `sql-db:fetch`. Wide numbers, dates
and JSON arrive as text and bytes as base64, except SQL Server decimals, which
tedious hands over as numbers. Cancel uses `pg_cancel_backend` from a side
connection on Postgres, `KILL QUERY` on MySQL, a TDS cancel on the SQL Server
session and the dropped request plus `KILL QUERY` on ClickHouse, which also
stops the server when a result is closed unread; SQLite cannot be interrupted and
blocks the host while it runs, so a cancelled call the host does not settle
within three seconds restarts it. Reading a run that a newer run on the same
connection closed is an error, not an empty end. In the renderer,
`sqlRemote.ts` runs the statements one at a time and wraps the pages in a
`SqlResultCursor`. On desktop the bridge is `window.lingua.db`; on the web,
`sqlWebDb.ts` is a bridge of its own for Turso and Neon, whose APIs answer
cross-origin requests: connections live for the tab only, their token or
password stays in that module's memory and is never stored, requests go with
`fetch` (no cookies, no referrer, no redirects, HTTPS only), and the same run
and edit guards (`sqlRunGuard.ts`) apply. D1's API refuses browsers, so it is
desktop-only, as are the socket engines. A web run registers for Cancel
before the driver handshake, so a Cancel during connection keeps its SQL from
being sent, and fetching from a closed run returns an error rather than an
empty end of result. Each password or token change gets a new credential
revision, and an authentication failure forgets the secret only when it came
from the current revision, so a late refusal cannot erase its replacement.

Copy to Local (`runtime/sqlCopyToLocal.ts`, with its SQL built in
`src/shared/sqlCopyToLocal.ts`) runs a read statement again through the
bridge, reads its pages, and fills a new Local table in batches of 50,000
rows inside one transaction (`copyBatchesIntoTable` in `duckdbClient.ts`).
Each batch travels as newline-delimited JSON of strings and is cast in
DuckDB to the column's mapped type. Each batch is first checked with
`TRY_CAST` and bytes are checked as base64 before they are written; a bad
value names its column and rolls the copy back. The table's COMMENT
records the connection's name and the time as JSON, which the Local
Explorer reads; never the SQL.

Declarative cross-source queries (`remote('<connection>', 'SELECT ...')` in
`src/shared/sqlCrossSource.ts`, staged in main by `src/main/sqlCrossSource.ts`
and orchestrated in `src/renderer/runtime/sqlCrossSourceClient.ts`) let a Local
DuckDB statement join tables across saved or session connections without
persisting intermediate tables or handing database credentials to DuckDB. A
lexer-aware scanner extracts up to eight read-only single-statement `remote(...)`
calls per statement (blocking DML, DDL, locking reads, `SELECT … INTO` and
administrative commands before execution, and marking Instant SQL previews as
`remote` so typing never triggers live remote queries). On desktop with the
native `sqlLocal` engine, `sql-db:stage-remote` streams pages from `sqlDbService`
directly into `lingua_remote_<uuid>.ndjson` inside the calling window's owned
`sqlLocal` staging directory (capped at 100,000 rows / 64 MiB per call) so bulk
remote rows never cross renderer IPC; web Turso/Neon and WASM mode fall back to
virtual-file staging over `sqlDbBridge`. Each `remote(...)` call rewrites to a
typed `read_json` subquery (or a schema-preserving `WHERE FALSE` subquery on zero
rows), drops its staging file once the query or open result cursor closes,
executes on a dedicated read-only session (`<id>#xro`) even when the saved
connection is writable, and stamps `fromConnection: true` on the response so
cross-source rows stay out of persisted SQL Workspace responses (`localStorage`)
and Run Capsules. Notebook SQL cells carry the flag onto their outputs, which
`withoutConnectionOutputs` (`src/shared/notebook.ts`) drops from the persisted
notebook state, `.linguanb` documents and `.ipynb` exports.

The catalog is read one level at a time through `sql-db:introspect`: the
schemas, one schema's objects, one schema's columns, or one object's detail
(columns, keys, indexes, size and DDL). `sqlHost/{mysql,sqlserver,clickhouse}Catalog.ts`
and `src/shared/sqlCatalog/{postgres,sqlite}.ts` (shared with the HTTP engines;
D1 hides its own `_cf_` tables, which it refuses to read)
pass names as bind parameters (`@p1` on SQL Server, `{p1:String}` on ClickHouse) (server-side prepared statements on MySQL, so
`NO_BACKSLASH_ESCAPES` cannot turn a name into SQL), or quoted for MySQL's
`SHOW CREATE`, and cap a level at 5,000 schemas or objects or 20,000 columns,
saying when it was cut. Each level reads inside a read-only transaction that is
rolled back (SQL Server bounds lock waits to 10 s instead, and ClickHouse reads
with `readonly = 2` and `max_execution_time`; Neon reads in a read-only batch, while libSQL and D1 run plain catalog statements bounded only by main's 30 s request timeout), stops after 25 seconds, and on Postgres pins `search_path` to
`pg_catalog, pg_temp`, so a function of the same name elsewhere on the path
never runs; the host first closes the connection's open result. Main checks
the level, the names (up to 256 characters), the kind and the routine
signature before the host sees them. The renderer keeps what it read in
`sqlRemoteCatalogStore`, in memory and per connection, with a generation
counter so an answer that arrives after Refresh is dropped; the Explorer,
completion (`useSqlRemoteCompletion`) and Quick Open read from it. Quick Open
stays unaware of SQL: the SQL panel registers its rows and their actions through
`utils/quickOpenScope.ts` while it is mounted.

## Notebook lazy-reactivity boundary

Notebook languages do not share one typed value graph. JavaScript and
TypeScript use a per-tab sandbox of structured-clone copies, Python uses a per-notebook scope,
and SQL uses the renderer-wide DuckDB connection. Lingua therefore does not
claim syntax-level dependency inference across languages. It uses conservative
document order instead:

1. When an executed code cell changes, changes language, moves across another
   code cell, is deleted, or runs again, that cell and previously executed code
   cells below it become `stale`.
2. Existing output stays visible with a warning. Never-executed cells remain
   idle, and Lingua never runs code automatically.
3. **Refresh stale** disposes the notebook-owned JavaScript/TypeScript sandbox
   and Python scope, then replays the executed prefix in document order through
   the requested stale cell. SQL cells that are not stale are skipped: their
   tables live in DuckDB, which the disposal does not touch. Replay stops on the
   first error or interruption.
   `duckdbClient` keeps a data generation that moves whenever the local engine
   loses its tables (an in-memory engine restarted or released, **Clear
   database**, persistence turned off before reconnecting, a native engine
   process exiting); each SQL cell run records the generation it started on.
   When it moves, SQL cells that ran fine on an older generation turn `stale`,
   and Refresh replays them like any stale SQL cell. A persisted database the
   next engine opens again keeps the generation.
4. The one exception is the first stale cell when its own edit made it stale
   (`cellEditedSinceRun`, transient): nothing above it is stale, so its Run runs
   it in place against the live kernels, and the cells below turn stale. A cell
   that changes an earlier value (`n += 1`, `list.push(2)`) applies that change
   again each time it runs in place; Refresh starts from the first cell.

A JavaScript or TypeScript cell binds each sandbox name to the value sent in
`structuredInputs`, as `const` only if it was declared so, and the worker reads
every name back in `finally`, so a throw or a top-level `return` keeps what the
cell had reached. `js-worker-shareable.ts` decides what crosses: a value arrives
whole or its name is removed from the sandbox, never stale or cut short. A
function, a Promise or another object structured clone rejects is left out of an
object and reads `null` in an array or as a Map value, and so is a built-in with
added fields; a Set or Map key of that kind, a throwing getter, or nesting past
700 levels removes the variable. Class instances become plain objects, and so do
errors with their own fields, a custom name or a `cause`.

Disposal also revokes the in-flight cell's session identity. A delayed SQL,
Python, JavaScript, or TypeScript completion returns `session-disposed` rather
than publishing outputs or status into a closed or same-ID reopened notebook.
Disposal also stops the runner the cell holds, so a closed notebook cannot keep
it from editor runs; a late settle no longer owns the new notebook lifetime.
The notebook hook counts active top-level cell/range/replay operations so an
older finalizer cannot hide the busy state of a newer operation.

The persisted notebook state includes the document plus a validated map of
cell IDs to execution stamps. This small ledger is necessary because a setup
cell can mutate a kernel without producing visible output; inferring execution
only from output would skip it after reload. Status details, latency, variable
flow, and undo state remain transient. Rehydration treats every ledger entry or
persisted output as stale because no runtime kernel survives the process.

SQL is the explicit boundary: DuckDB is shared with the SQL workspace, so a
refresh replays only stale SQL cells and cannot roll back tables or other side
effects that already reached that shared connection. Running a SQL cell again
replaces what it made: a plain `CREATE TABLE | VIEW` whose name the cell made on
its last run in this session (its variable flow; answers saved in the file never
decide a drop) is dropped and created again in one transaction, so a cell that
fails keeps the previous relation. `OR REPLACE`, `IF NOT EXISTS`, temporary relations and cells
that open or close their own transaction, or run a statement DuckDB refuses
inside one (`CHECKPOINT`, `VACUUM`, `ATTACH`, `DETACH`), run as written. The UI and capability
matrix describe this rather than promising notebook-isolated SQL snapshots.

## Notebook per-line answers

Each kernel reports what a cell answered line by line, stored on the code cell
as an optional `answers` list next to `outputs` (`NotebookLineAnswerV1`: line,
kind `value | output | error | table`, text, and type, size, rows, columns when
known). The field is additive: a notebook without it opens unchanged, a cell
that never answered serializes as before, and malformed answers are dropped on
read instead of rejecting the document. Answers are dropped when the cell's
source or language changes, because their lines no longer match, and a save
that would pass the document size limit only because of them writes without them.

- **JavaScript / TypeScript** — `notebookAnswers.instrumentJsAnswers` wraps each
  top-level expression as `__notebook_answer(line, (expr))` in place, and
  the composed cell body splices the cell in line for line (the session-delta
  captures go on the declaration's line), so a composed line maps back by a
  fixed offset. Console capture reads its caller's line from the stack under the
  worker's `sourceURL`. TypeScript lines map back through esbuild's source map.
  The cell body catches a throw and returns it with the answers so far, so the
  lines before the error keep their answers; the throw's line comes from its
  stack against a frame the catch reads on a known line, the same offset trick.
- **Python** — the run sets `autoLog: 'cell'`: the worker's AST pass
  answers module-level assignments by name (skipping generated `__` names) and
  passes each expression's value to a capture as a plain argument, so an error
  still stops the cell and walrus, await and `dir()` keep module scope.
  Scratchpad auto-runs set `autoLog: 'assignments'`: the same assignment
  answers, while expressions keep the lambda capture so one failing expression
  does not stop the run. An explicit `#=>` or `@watch` capture on a line wins
  over its assignment answer. A cell's answer is built with a bounded repr
  (`python-worker-cell-answer-source.ts`, about 200 characters: builtin lists,
  tuples, sets and dicts stop listing items, long strings keep their head) and
  sends `len()` as the size, so a long collection never becomes a long string
  and its tag keeps the real count; an int longer than the answer sends its digit
  count as the size, and one past Python's digit limit answers its leading digits
  instead of failing. Compiled with top-level await allowed. Every
  cell compiles as `<exec>`, so `python-worker-cell-source.ts` keeps the ids of
  the running cell's code objects: a print, or an error, from a function
  another cell defined answers on the line of this cell that called it.
- **SQL** — the last statement answers: a query with rows × columns on its first
  line, `CREATE TABLE | VIEW` with the made name and size on its last line
  (columns read from `DESCRIBE` and, for a table without DuckDB's row count,
  rows from `count(*)`; a view never runs twice), a write with its row count,
  and an error on the line DuckDB names.

When a kernel only gives the last expression, only that line answers.

The answer column draws each value, print and error with the shared
`AnswerObject` (`notebookAnswerView.notebookAnswerInput` maps a stored answer
to its input), so tags, tones and pictures match the editor's. A value the
kernel cut to its text cap reads as the head of its list, dict or string.
SQL tables and their sizes keep a notebook view of their own.

Makes and uses chips stay transient session state. A Python cell that ran
before this session (a reload, a restart) reads its chips from its source
(`notebookVarFlow.pythonMadeNames`: functions, classes, import aliases and
assignment targets at module level), and its uses from the Python cells above.

## Manual notebook document persistence

Regular code-file saves commit disk binding and formatted source without
replacing newer same-language session state. Stdin, argv, named input sets,
workflow/runtime choices and result-view toggles remain owned by the live tab.
Source edits arriving during the write remain dirty. Language-changing Save As
keeps its capability pruning; retitling still clears a one-shot timeout.

`.linguanb` v1 is the lossless document envelope, not a new schema. Selected-file
and project-tree opens parse that envelope without executing cells. Save and
Save As serialize notebookStore cells, outputs and execution order. FileTab.content
holds the last saved canonical envelope; notebookDocumentHash holds the SHA-256 of
actual last-read/committed disk bytes. Dirty compares the current persistible
payload with the baseline, excluding focus, kernel status, durations and heap.
Neither export downloads nor session recovery bind a new file implicitly.

The renderer writes only rootId/relativePath via fs:write-document, never an
absolute renderer path. Its expected hash is evidence, not authority. Desktop
validates capabilities, stages a same-directory private temporary file, rechecks
the grant and destination hash, then replaces by rename and removes leftover
staging files. Web FSA rechecks its live grant/hash and commits via close (or
aborts on conflict); it does not promise atomic rename. In-process saves serialize;
external processes are not locked, so this is optimistic conflict detection,
not a cross-process compare-and-swap or hermetic filesystem guarantee.

Save adopts only binding/baseline metadata. Edits and outputs produced during
an await survive and remain dirty. Errors, cancellation, revocation and conflicts
retain the in-memory document. Dirty close guards still protect edits made during
Save. External reload requires explicit acceptance when dirty, disposes the old
kernel and installs stale output evidence. Session recovery retains dirty local
cells and the original expected hash rather than adopting conflicting disk bytes.
Browser handles are session-scoped: after reload a recovered document needs an
explicit picker selection to bind again. No heap is restored and no code auto-runs.
Only manual disk saving is provided; local session persistence remains independent.

## Portable Capsule artifact boundary

Lingua keeps execution capture and multi-file sharing as two additive layers:

- `RunCapsuleV1` is the stable, single-source execution record consumed by the
  renderer importer, CLI replay, share links, and compatibility migrations.
- `CapsuleWorkspaceV1` wraps one sanitized Run Capsule plus explicitly selected
  open text tabs for local handoff and read-only inspection.

The wrapper deliberately does not add a project root, capability token, or
backend identity to the Run Capsule. Its shared codec rejects absolute and
traversing paths, duplicate portable paths, malformed nested capsules, and
bounded-size violations. The renderer exporter is the consent layer: it never
crawls disk, shows the exact selected content, flags possible secrets, and
requires a review confirmation before clipboard or file egress. The importer
opens supplemental files one at a time and never auto-executes them.

See [`CAPSULE_WORKSPACES.md`](./CAPSULE_WORKSPACES.md) for the wire shape,
limits, and CLI boundary.

## Run history and status surfaces

### Compare runs

With a tier that keeps run history, the Compare dock tab lists the execution history by day and diffs any two runs.
`executionHistoryStore.record` cuts a `RunCompareRecord`
(`utils/runCompareRecord.ts`) from each run's capsule: code up to 256 KiB,
stdout and stderr up to 64 KiB each, up to 200 inline values, the exit status,
and for successful SQL and HTTP runs a row or status summary. The record stays on the history
entry after the capsule cap strips older capsules, lives in memory only, and
leaves with the entry at the 50-run cap. The DuckDB Run Ledger keeps its
metadata-only contract. Removing a run's capsule, or Clear everything in
Settings › Privacy, drops the record too. Restore as new tab opens the earlier run's code in Run mode, never
running it.

### Last answer

Each finished run leaves a small summary on its tab (`FileTab.lastAnswer`,
`utils/lastAnswer.ts`) for Start and the palette: a numeral of up to 24
characters, its unit, a picture of up to 24 numbers, the duration, the change
from the previous duration, and when it ran. Bar pictures hold heights from 0
to 100, never the values behind them. Printed text passes through
`redactSecretsFromOutput` before it is clipped. Code runs answer with their last value,
SQL runs with the row count of the SQL tab, and HTTP runs with the status of the
HTTP tab. A whole-project test run answers on the recent project entry in
`lingua-project-store`. Region runs and runs that throw before a result keep the
previous answer. The summary persists through `lingua-session` as an optional
field: older sessions restore without it, and restore rebuilds it through
`sanitizeLastAnswer`, so a malformed or oversized entry is dropped or clipped. If
the summary chunk fails to load, restore keeps the tabs and drops their answers.
The execution history stays in memory.

Start lists these answers from the boot snapshot the restore prompt pins in
ask mode (`pendingRestoreTabs` in the session store follows it), never from
this session's autosave. Reopening one row calls `restoreSession({ only })`:
the tab joins the open tabs (`restoreTabs` with `append`) and the snapshot
keeps the rest, marked partial so a later full restore appends too. One restore
runs at a time, and any restore of the pinned snapshot closes the prompt.
The boot hook holds the prompt (`holdRestorePrompt`) instead of showing it:
Start releases it when it has no Pick up rows, and the first tab that opens
releases it while the whole snapshot is still offered; a restore drops it.
Since the prompt can show after a tab opened, a full restore appends to open
tabs as well. The
translator from saved tabs to editor tabs lives in `stores/sessionRestore.ts`
and loads on the first restore, so it stays off the startup graph.

### Start prompt

Start's one-line prompt (`components/Start/StartPrompt.tsx`) is a satellite
Monaco built on `getSatelliteEditorOptions`, with the gutter, scrollbars,
folding and line highlight off; Enter submits and pasted line breaks become
spaces. Start renders inside the lazy `CodeEditor` chunk, which already holds
Monaco, so the prompt adds no download to first paint and nothing to the boot
graph. `useStartPromptRun` calls `runnerManager.execute` with auto-log and keeps
the answer in its own state: it never calls `executeAutoRun`, so the global
`resultStore`, the console and the execution history never see it. JS and TS
run in the worker once `isLikelyComplete` passes and the line pauses for
`AUTO_RUN_DEBOUNCE_MS`, unless the jsTs run policy is Manual; other languages
run on Enter. A run waits while a notebook cell owns the runner
(`notebookRunnerLockStore`) or a manual run is going, starts once that owner
lets go, and drops its answer if a notebook claims the runner mid-run. Enter on
an answered line, or on any JS or TS line, opens it as a scratch tab, whose own
auto-run takes over the runner.

### Run state

Each run records the code and the stdin and arguments it started from in
`resultStore.ranCode` (manual runs in `publishRunStart`, Scratchpad in
`executeAutoRun`); a tab switch clears it.
`useRunStale` compares it with the editor: the
results are stale when the code differs, results are visible and nothing is
running. A Scratchpad whose policy runs on its own is only stale while the
incomplete-code gate holds it. The run policy (`shared/runPolicy.ts`, persisted
as `runPolicyByGroup`) maps each language group to a Scratchpad debounce:
500 ms, 1 s, or none for Manual, which `resolveAutoRunSchedule` treats like
Browser preview's Off. `Cmd/Ctrl+.` stops a manual run: the global shortcut is
bound only while a run is in flight, and the editor's command runs under the
`linguaManualRun` context key, so Monaco's Quick Fix keeps the key otherwise.

## Store persistence and schema versioning

Every Zustand store that uses `persist(...)` is schema-versioned through one
central registry: `src/renderer/stores/persistence/migrationRegistry.ts`. This exists so that when a persisted shape changes, old
`localStorage` payloads upgrade cleanly instead of corrupting returning users.

### The contract

Each persisted store declares two things in its `persist` options:

- `version: N` — the current schema version. This is zustand's native envelope
  version (stored as `{ state, version }` in `localStorage`), not a field
  inside the state. It **is** the store's `_schemaVersion`.
- `migrate: createMigrate('<storage-key>')` — routes rehydration through the
  central registry.

```ts
persist(creator, {
  name: 'lingua-example',
  version: 1,
  migrate: createMigrate('lingua-example'),
  partialize: s => ({ items: s.items }),
});
```

`createMigrate` is a thin wrapper over the pure `migrateState` engine. On
rehydrate, zustand calls it with `(persistedState, storedVersion)`; it replays
every registered step whose target version is newer than the stored version, in
ascending order, then returns the upgraded state.

Two safety properties :

- A **non-record payload** (garbage, a bare string, an array, `null`) or **a
  step that throws** resets that store to its in-memory defaults instead of
  crashing the boot. Custom `merge` functions still run afterward and must
  treat the persisted argument as optional (`persisted ?? {}` /
  `typeof persisted === 'object'`).
- An **unversioned (v0) payload** is treated as version 0, so the 0→N steps run.
  When a store has no shape change yet, its registry entry is an empty map and
  the migration is identity — the payload is preserved verbatim and zustand
  re-stamps the envelope to the current version.

When a real migration runs, a `persistence.migrated { store }` telemetry event
fires (store key only — no version numbers, no payload).

### How to author a migration (runbook)

To change the persisted shape of, say, `lingua-settings` (rename `oldKey` →
`newKey`):

1. Bump `version: 1` → `version: 2` in `settingsStore`'s `persist` options.
2. Register the upgrade step under the **target** version key in
   `migrationRegistry`:

   ```ts
   'lingua-settings': {
     2: (s) => {
       const { oldKey, ...rest } = s as Record<string, unknown>;
       return { ...rest, newKey: oldKey };
     },
   },
   ```

3. Add a v1→v2 fixture to `tests/stores/persistence/storeMigrations.test.ts`
   (the v0 back-compat case is already generated for every store).

The drift guard in that test fails CI if any new `persist(...)` store ships
without a `version` + `createMigrate(...)`, so a store can never silently go
unversioned.

### Stores across tabs

Zustand's `persist` does not sync tabs, and every write saves the store's whole
partialized state. A web tab holding an old copy would keep acting on a revoked
consent or a removed API key, then restore it on its next write.
`attachCrossTabSync` (`stores/persistence/crossTabSync.ts`) rehydrates on the
`storage` event, and on `pageshow` when the page returns from the back/forward
cache, where it received no events. The desktop app has one window, so nothing
fires there. Rules that keep it safe:

- It reads the current stored value, not `event.newValue`, which a later write may
  have replaced. Clear store writes defaults and then removes the key.
- It skips a stored value with another schema version. Zustand writes back after
  any version mismatch, so a tab on an old bundle and one on a new bundle would
  rewrite each other forever. An old-bundle tab stays stale until it reloads, and
  its next write can still overwrite newer data.
- A missing key means the store's `defaults`, without writing. Zustand's default
  merge keeps the live copy, which the next write would restore. This covers Clear
  store and `localStorage.clear()` (`storage` event with a null key).
- `keepLocal` names the fields that belong to one tab and resolves them against what
  was stored. A missing key skips it: a clear reaches session-only data too.
- Boot and migrations keep the store's own `merge`. The sync installs its merge after
  `create()`, where localStorage has already hydrated synchronously.
- A rehydrate writes nothing, and rewriting an identical value fires no event, so
  two tabs on the same schema settle. For the same reason `keepLocal` runs inside the
  merge: a `setState` afterwards would write.
- A tab writes only when its stored fields differ from what it last read or wrote.
  Zustand writes on every `set`, even one that changes nothing stored, and each write
  carries the tab's `keepLocal` fields. Without this check an idle tab finishing its
  DuckDB load replaces the open query tabs another tab just stored.
- A subscriber that reports or reacts to a user action checks
  `persist.hasHydrated()`, which is false while a rehydrate applies. Otherwise each
  tab would report the action again.

| Store | Kept per tab |
| --- | --- |
| `lingua-settings`, `lingua-ai`, `lingua-snippets`, `lingua-trust-events`, `lingua-env-vars` | Nothing |
| `lingua-utility-state` | History of tools whose stored persistence is off |
| `lingua-workspace-sql-state` | Open and active query, folded explorer, the newest response when it is transient |
| `lingua-workspace-tool-state` | Active request, environment and pipeline, the request in flight, the newest response when it is transient |

Stores that do not sync: `lingua-session` and `lingua-notebook-state` are each tab's
working copy, `lingua-utility-workspace` is its selected tool, and the rest hold
nothing sensitive or clearable. `lingua-license` has its own listener because a
rehydrate there revalidates with the server. A test in
`tests/stores/persistence/crossTabSync.test.ts` fails until a new persisted store
joins one of these lists.

Limits: rehydrating skips setter side effects, so a language change from another
tab is stored but the UI text changes only after a reload. Two writes a few
milliseconds apart still resolve to the last one, and a real change still stores that
tab's own `keepLocal` fields, so a reload opens what the last writer had open. Each
write parses the store in the other tab, which is the cost to watch for large SQL and
HTTP stores. Turning a tool's persistence off in one tab leaves its history in the
memory of both tabs, and only a clear removes it there.

### Blocked storage

With site storage blocked (block-all-cookies), reading `window.localStorage`
throws `SecurityError`, and `typeof localStorage` throws too, because it runs
the getter. The inline `lingua-theme-bootstrap` script probes it and, on a
throw, replaces the property with an in-memory `Storage`. Stores, `safeBoot` and
the panel layouts then run unchanged, and state is gone on reload. A failed
write alone does not trigger this, so full storage keeps its data.

The fallback has to live in that script: a module, even the first import of the
entry, can evaluate after chunks that already read storage, and the shell CSP
authorizes only the hash of that one inline script. `sessionStorage` throws the
same way and has no fallback, so renderer code must not read it.

The script marks this mode with `<html data-storage="memory">`, which
`isStorageEphemeral()` reads. In it the guided tour and the first-run and
first-snippet toasts do not start on their own, because they would repeat on
every load. The command bar says "not saved" in place of "autosave", a warning
says so on each boot, and the browser asks before a reload drops an edited tab.
A license is pasted again after a reload, so its device id is derived from the
license and the browser family and OS rather than minted: re-pasting and a
second tab reuse one web seat. Machines with the same browser and OS that both
block storage share that seat, which adds no bypass since the client already
chooses its device id.

## Browser permission posture

The Electron shell is **deny-by-default** for browser permissions. `src/main/permissionHandlers.ts` installs both
`setPermissionRequestHandler` (interactive requests) and
`setPermissionCheckHandler` (synchronous capability checks) on
`session.defaultSession` at the top of `app.on('ready')`, before any window
loads, so the first renderer request is already gated. Both delegate to one
pure predicate, `isPermissionAllowed`, so the policy has a single decision point.

### The contract

- `ALLOWED_PERMISSIONS` is the **complete, explicit** allow-list. Anything not
  in it — `media`, `geolocation`, `notifications`, `midi`, `hid`, `serial`,
  `usb`, `openExternal`, `fullscreen`, `pointerLock`, and any permission a future
  Chromium adds — is denied without a prompt.
- It currently contains exactly the two main-frame clipboard permissions the app uses:
  **`clipboard-sanitized-write`** (copy affordances — QR, JWT, snippets, share
  links, capsule export, SQL results, "Copy JSON" — call
  `navigator.clipboard.writeText` / `.write`) and **`clipboard-read`** (capsule
  import from the clipboard, the Utility Pipeline paste action, clipboard-on-focus
  paste detection after the Pro `DEV_UTILITIES` + user-consent gates, and
  clipboard suggestions behind the same gates call `navigator.clipboard.readText`).
  Denying either breaks real app-shell features with `NotAllowedError`.
- Subframes are denied even for those clipboard permissions, so sandboxed rich
  HTML and Browser Preview user code do not inherit the app shell's clipboard
  grants.
- Denied requests log `[permissions] denied "<name>" (<phase>)` — name + phase
  only, no origin/URL/PII — so a future feature that silently hits the wall is
  diagnosable.

### How to allow a new permission

1. Add the permission string to `ALLOWED_PERMISSIONS` in
   `src/main/permissionHandlers.ts` (this is the reviewed, deliberate change).
2. Update the allow-list assertion in `tests/main/permissionHandlers.test.ts`.
3. Prefer the narrowest permission that unblocks the feature; never widen to
   device permissions (`media`, `hid`, `serial`, `usb`, `geolocation`) without a
   concrete, reviewed need.

`shell.openExternal` is a main-process API and is NOT gated by these handlers;
opening external links keeps working. A drift-guard test asserts
`defaultSession` is the only session the app uses — if a partitioned session is
added later, it must install the same handlers.

## Renderer type boundaries

`src/renderer/types/index.ts` is a compatibility-only facade. Production
source imports the smallest domain leaf that owns its contract:

- `language.ts` — closed renderer language identifiers.
- `editor.ts` — tabs, editor state, and editor actions.
- `console.ts` — console entries, filters, collapse rows, and store state.
- `execution.ts` — runner requests, results, diagnostics, and worker replies.
- `settings.ts` — persisted settings state and settings actions.

All leaf dependencies are type-only, and the facade contains exports but no
behavior. `tests/build/rendererTypeBoundaries.test.ts` locks facade
compatibility, module budgets, dependency direction, and the rule that
production code never imports the facade.

The legacy desktop bridge remains ambient through `src/types.d.ts`, but types
with a cross-surface owner are import aliases rather than structural copies.
Shared runtime, formatter, dependency, Git, LSP, and license snapshot modules
keep main, preload, web, and renderer on one contract. The compile-time guard
in `tests/build/ambientTypeBoundaries.test.ts` rejects copied shapes and drift.

## Main-process background recovery

Git HEAD watcher diagnostics and Go/Rust language-server status observers are
best-effort notifications. Observer exceptions must not escape timer-driven
recovery or prevent process cleanup; launchers retain the authoritative status
before notifying observers. Git reports a failed HEAD emission as `resolve-error`
and keeps the subscription disposable even if diagnostic delivery also fails.

The desktop updater owns both its ten-second startup timeout and hourly poll.
Both timers are unreferenced and cleared on `will-quit`, including an early
quit before the initial check, so a quit cancelled from the unsaved-changes
prompt keeps the hourly poll. This stops scheduled checks; it does not cancel
an update request that has already started. A failed later check keeps an
already downloaded update in the `downloaded` state so Restart to update stays
available.

Native dependency installation keeps its five-minute timeout. An installer
that exits before the deadline settles by its exit code; if a descendant still
holds its pipes, capture drains for up to two seconds, then force-stops the
process group. If the direct installer exits after timeout, capture settles
after a 200 ms grace period. Cancellation force-stops
remaining process-group members before releasing ownership. A descendant that
leaves that group may survive; closing inherited output pipes bounds collection,
not filesystem or network authority.

## Telemetry responsibility boundaries

`src/shared/telemetry.ts` is a compatibility facade. Product code imports that
path; the implementation behind it is split by reason to change:

```mermaid
flowchart LR
    A["Application call sites"] --> B["telemetry.ts<br/>stable facade"]
    B --> C["catalog.ts<br/>events + property schema"]
    B --> D["valueCatalog.ts<br/>closed value registries"]
    B --> E["redaction.ts<br/>validation + privacy filter"]
    B --> F["transport.ts<br/>wire types + coarse metadata"]
    C --> E
    D --> E
    F --> E
    E -. "mirrored contract" .-> G["update-server/src/telemetry.ts<br/>defense-in-depth validator"]
```

The facade preserves existing imports while the responsibility modules remain
internal. Compile and runtime guards in
`tests/shared/telemetryArchitecture.test.ts` enforce the facade type contract,
exhaustive event/property registration, dependency direction, and per-module
line budgets. Worker parity remains independent: the server intentionally
mirrors the accepted schema instead of importing renderer code into its
deployment bundle.

## Read-only Git and project archive trust

Project queries require Git 2.36 or newer because earlier versions can treat
`core.fsmonitor=false` as a hook executable instead of disabling it. Queries
share one no-shell invocation boundary with an allowlisted host environment,
no inherited Git redirection/configuration, no global/system configuration
except forwarded `safe.directory`, `core.autocrlf`, `core.eol` and
`core.excludesFile` values, disabled fsmonitor/hooks, repository filter drivers
(clean/smudge/process), external diff/text conversion and recursive submodule
inspection, and no permitted transport for lazy object fetching. If filter
drivers cannot be enumerated, the status query reports unknown instead of
running. The explorer's change query reuses the enumerated drivers per
toplevel while the config files in the git and common directories that Git
itself reports for that toplevel (in the same `rev-parse` that validates it)
keep their identity (device, inode, size, timestamps), and until the HEAD
watcher sees HEAD or a config file in the git directory change (a linked
worktree's shared config relies on its identity alone). A config with `include`/`includeIf`
entries, and every single-file status query, enumerate on every query. The same watcher reports writes to the
git directory's `index`, so the explorer's change marks refresh after `git add`
even when the opened project is a subfolder whose own watcher never sees
`.git`. Missing local
objects degrade the relevant query rather than fetching or invoking a helper.
The host Git binary and its installation remain trusted.

This does not turn native Run or the integrated terminal into a sandbox: those
remain explicit execution of project code with the user's authority. Git query
hardening preserves linked worktrees and submodule roots whose legitimate
metadata lives outside their working tree; it does not require `.git` to be a
directory inside the opened root. Ignoring submodule changes in a parent query
does not prevent opening a submodule directly.

Project bundles cannot carry `.git` files/directories at any depth, including
case variants and NTFS/HFS aliases. Import rejects the entire archive before
opening a destination dialog or writing files. The existing `path-traversal`
rejection covers these filesystem-authority paths; `.gitignore`,
`.gitattributes`, and `.github` remain ordinary source files. Neither export nor
import changes the bundle schema or persisted user data.

References: [Git configuration](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsmonitor)
and [Git environment](https://git-scm.com/docs/git#_environment_variables).

## Desktop shell and startup

### Desktop shell navigation boundary

The main window may reload only its chosen renderer document. The navigation
policy compares complete normalized URLs, ignoring fragments but preserving the
path and query. The one query parameter it lets the document add is
`safe-mode=1`, which Reload in safe mode sets. A development server's origin
does not authorize other files on that server; the built renderer's document
is `app://lingua/index.html`, and
other files on that origin are not navigation targets. A `file:` document gets
no navigation authority at all. The same policy handles page-initiated
navigation and HTTP redirects. Resource loading and sandboxed preview documents
remain separate from main-window navigation.

Electron main-process loadURL calls do not emit will-navigate; those calls must
continue to use the chosen target, not an untrusted renderer payload. The
permanent real-Electron navigation smoke exercises both the built renderer on
`app://lingua` and a loopback server, including an actual redirect, reload,
fragments, Reload in safe mode and EN/ES.
See [Electron navigation events](https://www.electronjs.org/docs/latest/api/web-contents#navigation-events).

### Terminal desktop startup failures

`src/main/startup.ts` owns the terminal startup signal. Losing the single-instance
lock returns before IPC registration or window creation. Synchronous registration,
async initialization and renderer loading failures are observed by the same guard;
a failure cancels later work, attempts cleanup, displays one native EN/ES recovery
dialog, and exits with status 1 even if displaying the dialog itself fails. The
user-facing diagnostic contains only a stage and an allowlisted code, never the
thrown message, stack, filesystem path or token.

Renderer loading has an aggregate deadline that includes a pending load: thirty
seconds for the development server and two minutes for the packaged document,
which can be slow on a cold first launch. Only the development server receives
bounded retries; missing packaged HTML fails immediately. Window closure and final app quit cancel loading and retries,
and late load settlements cannot reopen a window. A window is shown only after
both successful loading and ready-to-show. Before-quit does not invalidate an
already initialized app because unsaved-change confirmation can cancel quitting.

The permanent startup smoke uses real Electron and built main code with isolated
profiles, synthetic initialization faults, a genuinely missing HTML document,
a pending load, and intentional quit. It captures native dialog arguments for
unattended runs; an explicit interactive mode displays the actual native dialog.
Neither mode validates signing or release-package fuses.

## Collection import contracts

`src/shared/importers/collectionTypes.ts` is the format-neutral leaf for
collection request, preview and commit shapes plus count/byte caps. Postman
and Bruno parsers and generic preview consumers depend on that leaf. Postman
retains compatibility re-exports of every moved contract; neither parser nor
variable engine behavior changes.

## How to extend this architecture

### If you add a new file-system operation

Follow this path:

1. Declare the channel, its arguments and its result in
   [`src/shared/ipcContract.ts`](../src/shared/ipcContract.ts); preload and
   main both type-check against it (see
   [Typed IPC contract](#typed-ipc-contract-single-source-of-truth)).
2. Expose it in [`src/shared/desktopBridge.ts`](../src/shared/desktopBridge.ts)
   (regenerating `rust/desktop/src/wry-bridge.js` via
   `node scripts/build-rust-desktop-bridge.mjs`) and mirror the method in
   [`src/types.d.ts`](../src/types.d.ts).
3. Parse its arguments in
   [`src/main/ipc/fs/fsArgs.ts`](../src/main/ipc/fs/fsArgs.ts) and implement the handler in the closest focused group under
   [`src/main/ipc/fs/`](../src/main/ipc/fs/) (`fsOperations` for ordinary
   capability-resolved file operations, or the search/bundle/watcher group for
   those domains). Keep `fileSystem.ts` as assembly only.
4. Decide whether the web adapter should support it in [`src/web/fs-adapter.ts`](../src/web/fs-adapter.ts).
   If it needs app state, add a hook and connect it in `src/web/connectAdapters.ts`.
5. Call it from renderer state or hooks, not directly from many UI components.

Reason:

- this keeps the API explicit and preserves desktop/web parity as much as possible

### If you want richer project lifecycle behavior

Common extensions might be:

- restoring the last open project on app launch
- storing per-project settings
- adding project bootstrap templates

Recommended approach:

- keep `useProjectStore` as the lifecycle orchestrator
- keep pure tree math in `projectTree.ts`
- keep file access in IPC

Reason:

- lifecycle policy, tree mutation logic, and trusted file I/O are different responsibilities

### If you want richer watch behavior

You have two realistic options:

#### Option 1: Stay with coarse invalidation

Improve stability without changing the contract:

- normalize duplicate events
- tune debounce timing
- ignore hidden or generated paths earlier

Best when:

- you want reliability more than granular live updates

#### Option 2: Introduce semantic watch events

This would be a larger redesign:

- normalize raw watcher events in the main process
- emit richer payloads such as `created`, `deleted`, `renamed`
- teach the renderer how to patch `nodes` incrementally

Best when:

- you truly need large-project performance beyond full visible-tree refreshes

Risk:

- cross-platform watcher behavior becomes part of your application logic

### If you want multiple watchers per project

Today the app assumes one root watcher per active project.

If that changes, you will need to redesign:

- the `watchers` map key/value model in the main process
- the meaning of `watchId`
- the stop/replacement policy in `openProject()` and `closeProject()`

Do not change only one side of that contract.

## What is intentionally not part of this architecture yet

To avoid confusion, these are **not** currently implemented as part of project lifecycle:

- multi-root workspaces
- automatic restore of the last open project
- per-file live watch subscriptions
- semantic watcher diffs in the renderer

That absence is deliberate. The current design optimizes for:

- safety
- deterministic refresh behavior
- clear trust boundaries
- desktop/web API shape consistency
