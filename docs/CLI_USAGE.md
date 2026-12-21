# Lingua CLI Usage

The CLI is the part of Lingua you use when an interactive experiment needs to
become a repeatable terminal command. It is a thin, headless surface over the
same shared utility adapters, `.lingua/` artifact parsers, SSRF-guarded Node HTTP
proxy, and Capsule schema the desktop app uses. It runs offline and does not
load Electron, React, or renderer-only code. Utility adapters execute off the
main thread in a `worker_threads` worker with a parent watchdog so catastrophic
regexes time out cleanly.

### Project checks and HTTP contracts

- `lingua run <file> --save-capsule <out.capsule.json> [--json]` saves a completed
  single-file execution as a redacted, host-path-scrubbed `RunCapsuleV1` JSON baseline
  (`0600`, written atomically, refusing directories, symlinks, and the source file being
  run). A failed save exits `2` with `capsule-write-failed`; a run that never launches
  saves nothing and reports `saveCapsuleSkipped`. When redaction or host-path scrubbing
  rewrites argv or stdin, the capsule lists them in `privacy.redactedInputs` (and as
  `input.*` entries in `privacy.omittedFields`, so older verifiers fail closed too).
  `capsule verify` / `capsule diff --target` refuse it as `inconclusive` (`redacted-inputs`,
  exit `6`), `repro run` refuses before launch with a `redacted-inputs` receipt, and
  `capsule replay` still runs but warns (`redactedInputs` in `--json`).
- `lingua capsule diff <baseline> [<candidate> | --target <file>] [--max-bytes <bytes>] [--timeout <ms>] [--env NAME=value ...] [--json]`
  compares two validated Capsules without executing, or runs `--target` against the
  baseline, returning a redacted byte-bounded unified diff envelope (`schemaVersion`,
  `redaction`, `truncated`, `untrusted`, `budget`, `diff.stdout`/`diff.stderr` with
  `firstDiffLine` and hunks). Both modes compare the redacted, host-path-scrubbed
  streams; streams a capsule omitted are listed in `incompleteFields` (not `truncatedFields`)
  and make the verdict `inconclusive`. Exits `0` (`same`), `5` (`changed`), or `6` (`inconclusive`).
- `lingua open <path> [--dry-run] [--json] [--quiet]` classifies a local file, directory,
  or Run Capsule (`*.json` passing `parseRunCapsule`) without executing it, refuses symlinks,
  and opens a `lingua://` deep link (`open`, `capsule`, or `project`). `--dry-run` skips
  launching the OS protocol handler. `--json` uses the shared evidence envelope with
  host-path-scrubbed `target` and never echoes raw absolute paths. Desktop continues to
  enforce its own approval list (`fs:reopen-file` / `fs:reopen-root`) and stages Capsules
  in confirm-first import preview.
- `lingua project check [<dir>] [--json]` validates `.lingua/http/*.json` and
  `.lingua/sql/*.sql` using the same parsers as the app. It exits `0` when every
  file is `ok` (including `secret-literal` warnings) and `1` when any file is
  `invalid` or `degraded` (optional HTTP blocks that would be dropped on import).
- `lingua http run <file.json> [...] [--env <exported-env.json>] [--var-from-env NAME ...] [--timeout <ms>] [--max-body <bytes>] [--allow-private-hosts] [--json]`
  interpolates exported environments and `process.env` secrets (never argv values),
  refuses unresolved `{{variables}}` with exit `1` before any network call, allows
  loopback by default while blocking private/metadata hosts with exit `3` unless
  `--allow-private-hosts` is set, runs assertions (exit `5` on failure) and captures
  with secret masking, and caps emitted bodies to `--max-body` (default 64 KiB).

Start with the task-based, searchable guide at
[`linguacode.dev/cli`](https://linguacode.dev/cli) if you are learning the CLI.
This file is the precise in-repository reference for maintainers, automation,
and compatibility checks.

## AI agents

The public Agent Plugins 1.0 manifest at [`plugin.json`](../plugin.json)
packages [`skills/lingua-verify/SKILL.md`](../skills/lingua-verify/SKILL.md).
The instruction-only skill teaches shell-capable agents to select the narrowest
CLI command, request stable JSON, interpret exit codes, and report execution
evidence without adding an MCP server, background hook, or new authority.

Install and trust the CLI separately before enabling the skill. The skill never
installs software, supplies environment values, or treats `lingua run` as a
sandbox. See [`AGENT_INTEGRATION.md`](./AGENT_INTEGRATION.md) for client setup,
the complete evidence workflow, and the distinction from Lingua Desktop's
read-only local MCP server.

## Install / build

On macOS, install the dedicated Homebrew formula. It downloads the immutable
release tarball directly, installs `node@26` as a dependency, and exposes
`lingua` on `PATH` without invoking npm:

```bash
brew install johnny4young/tap/lingua-cli
lingua --help
```

This formula is separate from the `lingua` cask: the formula installs the
headless command, while `brew install --cask johnny4young/tap/lingua` installs
the same Desktop application distributed in the `.dmg`.

`@linguacode/cli` also remains published on npm. The package is dependency-free
and declares Node.js 26 in `engines.node`:

```bash
npm install -g @linguacode/cli   # or: npx @linguacode/cli --help
lingua --help
```

Contributors and anyone tracking `main` ahead of a release build from the repo
instead:

```bash
git clone https://github.com/johnny4young/lingua
cd lingua
pnpm install                    # runs `prepare` → builds dist/cli/lingua.cjs
pnpm run build:cli              # explicit rebuild
pnpm run package:cli            # validated npm tarball; native archive on Linux/Windows x64
```

The binary is `dist/cli/lingua.cjs`. The `prepare` script rebuilds
it whenever you `pnpm install` so a fresh `git pull` does not require
a manual rebuild.

To link the CLI globally on your machine for dev:

```bash
pnpm link --global              # exposes `lingua` on PATH
lingua --help
```

To uninstall:

```bash
pnpm uninstall --global lingua
```

## Distribution artifacts

When `release_cli` is enabled, the release workflow builds all three CLI
delivery artifacts from the same bundled command surface:

- `linguacode-cli-<version>.tgz` — dependency-free `@linguacode/cli` package
  for Node.js 26 on every Node-supported platform;
- `lingua-cli-v<version>-linux-x64.tar.gz` — standalone Linux executable;
- `lingua-cli-v<version>-windows-x64.tar.gz` — standalone Windows executable.

The standalone archives use Node's single-executable application format, so
utilities and Capsule validation do not need a separate Node installation.
JavaScript and TypeScript execution deliberately resolves a host Node.js 26
binary from `PATH` rather than recursively launching the Lingua SEA; other
languages need their matching host toolchains. Every standalone build runs
`--version`, a real utility, and a JavaScript execution smoke before archiving.
The release payload includes these artifacts in `SHA256SUMS.txt`, while the
Windows executable is signed after its embedded blob is injected whenever the
Authenticode secrets are configured.

The npm tarball is intentionally separate from the private desktop
`package.json`: it contains only `bin/lingua.cjs`, its README, the commercial
license, and its package manifest. The manual `publish-cli.yml` workflow
promotes only the checksum-verified tarball attached to an already-published
stable GitHub Release; it never rebuilds from a moving branch. The first
version uses one short-lived granular environment token with read/write access
to the `@linguacode` scope and Bypass 2FA enabled because npm cannot configure
trusted publishing before the package exists. That token is revoked after the
bootstrap. Later versions use stage-only OIDC and require a maintainer's 2FA
approval before becoming public. Verification runs before the protected
environment asks for approval, and the promotion job rechecks the transferred
tarball before either credential path can reach npm.

The Homebrew `lingua-cli` formula consumes that same checksum-pinned npm-format
release tarball directly from GitHub. npm is a publication format and optional
installation channel here, not a command Homebrew runs on the user's machine.

Use `pnpm run distribution:status` for a read-only comparison of the latest
public release, npm package, Homebrew tap, and generated winget manifests. The
report can also emit machine-readable JSON or bilingual standalone HTML. It
never reads credentials or changes a registry. Save JSON with `--output`, then
use `--input` to render both languages from the exact same evidence without
another network probe.

The registry was bootstrapped from `v1.0.1` with a one-time granular token.
Every later version is staged through trusted publishing for maintainer review
and 2FA approval instead, so a publish is never a single unreviewed step. Each
npm version must come from a published immutable release: a tag that predates
the CLI packaging pipeline cannot be reused, because publishing newer
post-release code under an older version would create false version parity.
The complete bootstrap, trusted-publisher, staged approval, clean-install, and
rollback sequence lives in
[`runbooks/distribution-channels.md`](./runbooks/distribution-channels.md).

## Shell completion

Homebrew installs Bash, Zsh, and Fish completions automatically. For npm,
standalone, or development installs, run the guided installer:

```bash
lingua completion                 # detect shells, show paths, ask once
lingua completion --dry-run       # inspect without writing
lingua completion install --yes   # non-interactive approval
```

The assistant detects supported executables on `PATH`, identifies the current
shell from `SHELL`, and shows every target before asking for confirmation. It
writes Bash and Fish scripts to their standard user completion directories.
For Zsh it also maintains one clearly delimited block in `.zshrc`, making
repeat runs idempotent. In a pipe or CI environment it refuses to write unless
`--yes` is present.

`lingua completion bash|zsh|fish` remains the low-level, deterministic,
network-free generator. It never emits ANSI styling, so its output can still
be sourced or redirected manually.

### Bash

```bash
source <(lingua completion bash) # current session

# Persistent with bash-completion (create the directory if needed)
lingua completion bash > ~/.local/share/bash-completion/completions/lingua
```

### Zsh

```zsh
mkdir -p ~/.zfunc
lingua completion zsh > ~/.zfunc/_lingua
fpath=(~/.zfunc $fpath)
autoload -Uz compinit && compinit
```

Keep the `fpath` and `compinit` lines in `.zshrc` for future sessions.

### Fish

```fish
mkdir -p ~/.config/fish/completions
lingua completion fish > ~/.config/fish/completions/lingua.fish
```

All three scripts complete commands, command-specific flags, color modes,
Capsule actions, completion installation, shells, files, and the shared
utility registry.

## Commands

### `lingua utility <utility-id>`

Runs a single utility adapter against an input. Adapters are pure
functions extracted from the renderer into shared modules.

```bash
echo '{"a":1}' | lingua utility json-format
lingua utility json-format --input data.json --option indent=4
lingua utility base64-encode --input README.md
lingua utility base64-decode --input b64.txt
lingua utility url-parse --input url.txt
lingua utility regex-replace --input src.ts \
  --option pattern='\d+' --option flags=g --option replacement=N
lingua utility diff-text --input new.txt --option baseline="$(cat old.txt)"
```

The `url-parse` result groups decoded query names under `searchParams`. A
single value is a string; repeated values are an array in occurrence order.
Every name is treated as data, including `__proto__`, `constructor` and
`toString`; empty values remain empty strings.

Flags:

- `--input <file>` — read from `<file>` instead of stdin.
- `--option key=value` — pass adapter options. Repeated. The available
  keys for each adapter are listed by `lingua list utilities --json`.
- `--json` — emit `{ ok, value?, reason?, detail? }` on stdout
  instead of plain text. Stable across releases; snapshot tests pin the shape.
- `--quiet` — suppress error stderr. Success stdout is preserved so
  pipelines stay byte-stable.
- `--color <auto|always|never>` — control human-facing diagnostic styling.
  The default `auto` colors only a capable TTY and honors `NO_COLOR`.

### App → CLI: save, validate, then optionally replay

After a run, open **Settings → Account → Run capsules**. **Export latest run**
copies JSON; **Save JSON for CLI** writes the same sanitized `RunCapsuleV1` to a
file (a capability-scoped Save dialog on desktop, a download on web). The
suggested name is `lingua-run.capsule.json`. Importing that JSON back into
Lingua opens a read-only preview first and never runs it.

Open a terminal in the saved file's folder and run validation first:

```bash
lingua capsule validate "lingua-run.capsule.json" --json
```

Inspect `source.content` in the JSON. Only if you trust that code, use the
separate replay command:

```bash
lingua capsule replay "lingua-run.capsule.json" --json
```

The app shows both commands separately with explicit Copy buttons. If you
chose a different filename or folder, change the quoted path. Copying a
command does not invoke the CLI; validation does not execute code, while
replay executes locally with your OS permissions.

For a deterministic repository example, use
[`examples/deterministic-run.capsule.json`](./examples/deterministic-run.capsule.json)
from the repository root:

```bash
lingua capsule validate docs/examples/deterministic-run.capsule.json --json
lingua capsule replay docs/examples/deterministic-run.capsule.json --json
```

The example's source prints `3`, its recorded stdout is `3\n`, and replay's
comparison reports `matches: true` with Node.js 26 available. It is a
single-source fixture, not a Capsule Workspace or a promise of identical
results for arbitrary code, dependencies, or machines.

### `lingua capsule validate <file>`

Validates a Lingua run capsule (RunCapsuleV1) using the same
validator the desktop app's Settings → Account → Run Capsules
section calls. Exits 0 on success and prints a one-line summary;
exits 1 with the closed-enum reject reason on failure.

```bash
lingua capsule validate ./build-output/run.capsule.json
lingua capsule validate ./build-output/run.capsule.json --json
```

Closed-enum reject reasons:

- `file-not-found` — `<file>` does not exist (ENOENT).
- `read-failed` — read error (e.g. EACCES).
- `invalid-json` — not parseable JSON.
- `unsupported-version` — the schema version is malformed, too old, or has no
  complete registered migration path.
- `capsule-from-newer-app` — the capsule is valid but was written by a newer
  Lingua; update the app instead of treating the file as corrupt.
- `oversized` — capsule > 4 MiB.
- `missing-required-field` — schema-required key missing.
- `invalid-field-type` — schema-typed key carries the wrong shape.

### `lingua capsule replay <file>`

Validates the Capsule, verifies that `source.content` still matches its
recorded SHA-256 hash, and then executes the recorded source with its saved
stdin and argv. The plain-text mode forwards the new stdout/stderr and reports
whether status, stdout, and stderr match the recorded run. JSON mode emits one
stable envelope with the recorded status, the fresh run, and the comparison:

```bash
lingua capsule replay ./build-output/run.capsule.json
lingua capsule replay ./build-output/run.capsule.json --json
lingua capsule replay ./build-output/run.capsule.json --timeout 60000
lingua capsule replay ./build-output/run.capsule.json --env MODE=development
```

`--timeout <ms>` and the repeatable `--env NAME=value` mean the same as in
`lingua run`; `capsule verify` and `capsule verify-suite` take both too.

Replay is intentionally fail-closed:

- Tampered source (`content-hash-mismatch`) is never executed.
- Browser-preview Capsules are rejected because the headless CLI has no DOM.
- JavaScript and TypeScript Capsules recorded in `worker` or `node` mode are
  replayable; `deno` and `bun` modes are rejected rather than silently
  substituting Node. TypeScript uses Node type stripping (Node 26), so
  annotated source runs as recorded; Node picks CommonJS or ESM for
  TypeScript `node` mode, and `worker` mode stays CommonJS.
- Rust Capsules compile with `--edition 2024` when `rustc` reports 1.85 or
  newer and `--edition 2021` otherwise, matching `lingua run` and the desktop
  app's Auto setting. The CLI always uses that Auto rule, so a Capsule recorded
  on desktop with a fixed edition may replay differently.
- A missing host runtime exits with code 3 instead of pretending the replay
  completed.
- A successful replay may still report `comparison.matches: false`; output
  drift is evidence, not a runtime failure. Scripts can inspect the comparison
  object when exact reproducibility is required.

New JavaScript/TypeScript Worker capsules preserve the newline emitted by each
console call in recorded stdout/stderr, so a plain `console.log(3)` compares
with Node's `3\n` output. Replay still compares the recorded and fresh streams
exactly; it does not normalize unrelated runtime differences. Older capsules
that omitted the final console newline remain valid but may report output drift.

Recorded argv reaches the program verbatim, including values that start with
`-`. Captured JavaScript/TypeScript source runs through `node -e`, so
`process.argv[1]` is the first recorded argument, except for capsules saved by
`lingua run --save-capsule`, which record `input.argvConvention: "file"` and
replay with `process.argv[1]` as the script and arguments from `process.argv[2]`,
exactly like `lingua run file.js`; Python sees `sys.argv[0]` as
`-c`. Sources above 64 KiB (8 KiB on Windows) exceed what one command-line
argument can carry, so they run from a private temporary file that is removed
afterwards, and capsules with the file convention always run that way so
`process.argv[1]` and `require.main` name a real script. Node keeps the same `process.argv`, but relative `require`/`import`
then resolve against that temporary file, and Python's `sys.argv[0]`, Ruby's
`$0` and Lua's `arg[0]` name it. Lua with recorded argv always uses such a file.

RunCapsuleV1 stores one source buffer, stdin, and argv. It does not carry a
project root or sibling files, so relative imports and project-only dependencies
are outside this replay boundary. Use `lingua run <project-directory>` when the
project itself is available on disk.

The app's additive `CapsuleWorkspaceV1` format can carry explicitly selected
supplemental text files for read-only handoff, but the CLI intentionally does
not validate or replay that wrapper and does not resolve its imports. Extract
the nested `capsule` only when its single source is independently replayable;
otherwise run the actual project directory. See
[`CAPSULE_WORKSPACES.md`](./CAPSULE_WORKSPACES.md).

Compatibility is exercised from an immutable `v0.15.0` artifact through the
same shared parser, renderer importer, CLI validator/replay path, and web import
surface. When a future schema version is introduced, that old artifact must
continue to reach the current shape through the registered migration chain.

The content hash is an internal consistency check, not an authenticity
signature: anyone who can edit a Capsule can also replace its source and
recompute the hash. Replay executes the source as a local child process with the
current user's operating-system permissions, even when the recorded mode was a
browser Worker. Only replay Capsules from sources you trust.

### `lingua run <file-or-directory>`

Executes a source file or a conventional project root through installed host
toolchains. Commands are spawned as argument vectors without a shell. Supported
file types are JavaScript, TypeScript (Node type stripping), Python, Go, Rust,
Ruby, and Lua. A single Rust file compiles with `--edition 2024` when `rustc`
reports 1.85 or newer and `--edition 2021` otherwise, the same rule as the
desktop app's Auto setting:

```bash
lingua run ./scripts/check.ts -- --verbose
lingua run ./analysis.py --stdin fixtures/input.txt
lingua run ./hello.rs --timeout 60000 --json
lingua run ./my-project --env MODE=development
```

Project-root detection is explicit and ordered:

1. `package.json` with `scripts.start`, then `scripts.dev`, then a valid `main`.
   On Windows the script runs through the absolute `COMSPEC` and the `npm.cmd`
   found on an absolute `PATH` entry, with every argument escaped for cmd.exe.
2. `go.mod` → `go run .`.
3. `Cargo.toml` → `cargo run --quiet --`.
4. A conventional entry such as `main.py`, `explore.py`, `index.js`, or
   `src/index.ts`.

Framework-specific projects should pass their executable source file or invoke
their framework launcher directly when starting that source alone would not be
meaningful.

When a required host runtime is absent, plain output names the runtime, gives a
platform-aware installation action, shows the verification command, and links
to the troubleshooting guide. JSON output preserves `reason: missing-runtime`
and adds a structured `recovery` object so CI or wrappers can present the same
next step without parsing prose.

Execution flags:

- `--stdin <file>` — forward the file as program stdin. Without it, piped stdin
  is forwarded; an interactive TTY sends EOF instead of hanging.
- `--timeout <ms>` — parent-owned wall-clock limit from 100 to 300000 ms;
  defaults to 30000 ms. Waiting for piped stdin to close gets its own window
  of the same length, and the program's clock starts once stdin closes, so a
  slow producer does not eat into the run; a pipe that never closes reports
  `timeout`. Timeout, Ctrl+C, SIGTERM and SIGHUP request subprocess-tree
  termination; a second signal forces termination immediately. On POSIX,
  remaining group members are force-stopped even if the direct child closes
  first. Windows requests tree termination before killing the parent. Once a
  timeout or stop has been requested, an escaped descendant that retains an
  output pipe after the direct child exits ends collection after a 1.5-second
  grace period; before that, the run waits for the timeout. Process groups are not
  containment: a process that deliberately leaves the group may survive.
- `--env NAME=value` — repeatable explicit environment value. Arbitrary parent
  environment variables are not inherited; only audited toolchain/location
  keys are copied. Dynamic-loader injection keys and `NODE_OPTIONS` are blocked.
- `--` — every remaining token is forwarded to the program unchanged.
- `--json` — emit one `{ ok, run }` envelope instead of raw output.
- `--quiet` — suppress Lingua diagnostics while preserving program output.

Plain mode streams stdout and stderr while the program is running, so servers
and long-running projects expose progress immediately. Each stream is bounded
to a 1 MiB budget per invocation, including reserved space for an explicit
truncation marker. JSON mode buffers the same bounded values so stdout remains
exactly one parseable document.

`lingua run` is an execution tool, not an OS sandbox. Shell-free argument-vector
spawns, the environment allowlist, output budgets, and process-tree timeouts
reduce injection and resource hazards, but the target still has the current
user's filesystem and network permissions. Run only code you trust or place the
CLI inside your own container or sandbox.

### `lingua list utilities`

Prints the adapter registry. Useful when discovering what's
available, especially in CI scripts.

```bash
lingua list utilities          # tab-separated id / kinds / options
lingua list utilities --json   # structured for tooling
```

### `lingua --version` / `lingua --help`

`--version` (or `-v`) prints the CLI version (bound at bundle time
from `package.json`). `--help` (or `-h`) prints the help text.

## Output and error contract

`--color=auto` is the default. It uses the color capability of the destination
stream and disables styling whenever `NO_COLOR` is present. An explicit
`--color=always` or `--color=never` takes precedence over the environment.
Structured JSON and generated completion scripts never contain ANSI bytes,
even with `--color=always`.

Every human-facing Lingua failure now uses one grep-friendly shape:

```text
lingua run: error[missing-runtime]: Required runtime "lua" is not available on PATH.
```

The value inside `error[...]` is the same stable `reason` emitted in JSON:

```json
{
  "ok": false,
  "reason": "missing-runtime",
  "detail": "Required runtime \"lua\" is not available on PATH."
}
```

This contract also applies to malformed argv. For example,
`lingua unknown --json` returns a parseable `invalid-arguments` document rather
than mixing a plain error into stderr. Command-specific success envelopes and
the documented exit codes remain unchanged.

## Exit codes

CI scripts can depend on these numbers being stable across releases.
Adding new codes is allowed; renumbering existing ones is forbidden
(snapshot-tested in `tests/cli/parseArgs.test.ts`).

| Code | Name                    | Meaning                                                                                      |
| ---- | ----------------------- | -------------------------------------------------------------------------------------------- |
| 0    | `ok`                    | Success.                                                                                     |
| 1    | `userInputError`        | Bad CLI args, unknown utility id, missing file, malformed `--option`, schema-rejected input. |
| 2    | `runtimeError`          | Adapter/runtime failure, non-zero program exit, timeout, or stopped execution.               |
| 3    | `unsupportedCapability` | Unsupported source/runtime mode, binary utility output, or required host runtime missing.    |
| 4    | `internal`              | Caught exception we did not classify.                                                        |
| 5    | `verificationFailed`    | Strict verification found stream drift in a successful run.                                  |
| 6    | `verificationInconclusive` | Strict verification could not establish complete evidence.                               |

## Out of scope

- `lingua lesson validate` — lesson validation is not exposed through the CLI.
- macOS standalone binary — the Homebrew `lingua-cli` formula is the primary
  macOS CLI channel, with npm as an alternative, until the raw executable has
  its own Developer ID notarization path.
- A trusted Windows signature — the repository reports its public readiness
  deterministically, but signing still requires external credentials.
- Localized CLI copy — the CLI currently ships English-only copy.
- Multi-file Capsule Workspace replay — the app can inspect the additive
  wrapper, but the CLI intentionally executes only stable single-source Run
  Capsules or real project directories.

## CI integration tips

```bash
# Validate every capsule produced by a build pipeline
for capsule in build/*.capsule.json; do
  lingua capsule validate "$capsule" --quiet \
    || { echo "Invalid capsule: $capsule"; exit 1; }
done

# Format JSON ahead of a snapshot diff in CI
lingua utility json-format --input expected.json --option indent=2 \
  > expected.formatted.json
```

## Strict Capsule verification

Available in CLI 1.6.0 and later; feature-detect it in help on older installs.
Use `lingua capsule verify ./run.capsule.json --json` to check a complete,
successful recording against a new execution of its **captured** source. The
source hash is checked before execution. Comparison is exact for status,
stdout, and stderr; no whitespace normalization is performed. A missing stream
without an omission flag means an empty stream. Non-success baselines, omitted
required evidence, rich outputs, and per-line results cannot supply this
initial verifier's complete oracle. Recordings that ran on Pyodide, Go
WebAssembly or Ruby WASM come from a different engine than the CLI runtime, so
they are refused as `inconclusive` before execution, as are capsules whose
`privacy.redactedInputs` says the saved argv or stdin were rewritten by redaction
(`redacted-inputs`). The verifier reads the
runtime the capsule records and refuses one it does not know; a capsule
without one counts every Python and Go recording and a web Ruby recording as
divergent.

The JSON `ok` field is true only for `verdict: "pass"`. Output drift is `fail`
and exits 5. Incomplete baseline or clipped output is `inconclusive` and exits
6. Input errors (1), runtime failure/timeout (2), unavailable capabilities (3),
and internal errors (4) retain their existing exit classification and never
produce a pass. The result exposes recorded and actual runtime labels and
explicit output-truncation flags when present.

This executes local code with host permissions. It does not authenticate the
author, provide a sandbox, recreate dependencies, or promise that CLI and
browser engines are identical. It also does not verify later changes to a
project file: this command uses the source inside the recording. `validate`
remains non-executing; `replay` still exits according to execution success,
even when its comparison reports drift.

## Current-file regression suites (CLI 1.6.0+)

`lingua capsule verify <file> --target <relative-file> --json` checks the current saved file, not the captured source. `lingua capsule verify-suite <suite> --root <directory> --json` consumes suite v1. See [Capsule regression cases](CAPSULE_REGRESSION_CASES.md) for schema, bounds, trust and verdicts. Both commands ship in CLI 1.6.0 and later.

## Permissioned reproductions (experimental, source builds)

`lingua repro` wraps a JavaScript Run Capsule into a reproduction envelope that
names what the code may do, lets the recipient review it, and runs it only
inside a containment backend that enforces every required control. The design
and limits are in the
[permissioned reproduction ADR](PERMISSIONED_REPRO_ADR.md).

```bash
lingua repro pack ./run.capsule.json --entry main.mjs --file lib/sum.mjs > repro.json
lingua repro review ./repro.json
lingua repro run ./repro.json --approve <token> --json
```

- `pack` prints the envelope to stdout. The capsule source becomes the entry
  (`.mjs` or `.cjs`); each `--file` is read relative to `--root` and stored with
  its hash. `--node <major>` records the Node.js major the reproduction asks
  for (default: the one running the CLI). A file that resolves outside the root
  through a symbolic link, or is not UTF-8 text, is refused. The request denies network, keeps inputs
  read-only and allows only disposable scratch and output areas. Possible
  secrets are reported on stderr; file contents are not changed.
- `review` executes nothing. It checks every hash, narrows the request to the
  local ceiling, lists the required controls, says whether a backend on this
  host can enforce them, and shows its effective control statuses and ambient
  host grants before the approval token for this exact content and policy.
  JSON includes `effectivePolicy` (null when there is no enforceable policy),
  plus `probedControls` and `ambientGrants` from the probed backend, even if a
  required control is missing. Without a backend, both are empty and human
  output marks ambient grants unavailable. These host-specific details are for local review; do not
  share them without checking their contents.
- `run` refuses before launch when the token does not match (exit 1), or when
  no backend is available, a required control is not enforced, or the host
  Node.js major differs from the request (exit 3). On macOS it stages the
  reviewed bytes in a private directory and runs them under Seatbelt with no
  network, no child processes and writes only to scratch and output, then
  compares status, stdout and stderr exactly with the capsule. A match exits 0,
  a mismatch or a denial exits 5 and missing evidence exits 6. Denials are not
  observable on macOS, so compliance reads `not-observed`, never `clean`. In
  human mode control characters in the program output are shown as `\xNN`
  escapes so it cannot rewrite the terminal; with `--json`, stdout carries the
  receipt, the verdict and the exact program output.

There is no fallback to `capsule replay`, a wider policy or an unsandboxed run.
