# Lingua

**The offline-first code runner and scratchpad for JavaScript, TypeScript, Python, Go, Rust, Ruby and SQL.**

Open it, write code and see the result next to each line. Lingua also brings a debugger, an HTTP client, a database client, notebooks and 30+ developer utilities into one app, on macOS, Windows, Linux and the web. It is the multi-language answer to RunJS: the same "open, write, run" ergonomics, with Python, Go, Rust, Ruby and SQL as first-class citizens.

[**Try it in your browser**](https://app.linguacode.dev) · [**Download**](https://github.com/johnny4young/lingua/releases/latest) · [CLI](https://linguacode.dev/cli) · [Docs](./docs/README.md) · [Pricing](https://linguacode.dev/pricing) · [Website](https://linguacode.dev)

[![Latest release](https://img.shields.io/github/v/release/johnny4young/lingua)](https://github.com/johnny4young/lingua/releases/latest)
[![CI](https://github.com/johnny4young/lingua/actions/workflows/ci.yml/badge.svg)](https://github.com/johnny4young/lingua/actions/workflows/ci.yml)
[![Node 26](https://img.shields.io/badge/node-26-brightgreen)](https://nodejs.org)
[![License: FSL-1.1-MIT](https://img.shields.io/badge/license-FSL--1.1--MIT-6f42c1)](./LICENSE)

![Lingua running Python with inline results next to each line and the console docked below](website/public/screenshots/tour/workspace-python.png)

## What you get

- **An answer column:** every line answers beside its code, joined by a dotted leader, with typed answers: bars and sparklines for numbers, tables for rows, swatches for colours, and a gauge when the line compares a number with a threshold.
- **A live run signal:** while JavaScript, TypeScript or Python runs, the run rail, the run meter and the answer column show the line it is on and each loop's pass.
- **Run meter and run rail:** the meter holds the run's state, its time and the tab's last runs; the rail beside the gutter marks what ran, what failed and where the debugger paused.
- **Record run:** JavaScript, TypeScript and Python runs keep every step to replay in the Timeline, with the variables and the call stack as of each step.
- **A Start launcher:** a prompt that answers one line of JavaScript as you type, your last session's tabs with their answers, and New tiles for every language and workspace.
- **Lingua Ink and Lingua Paper:** a near-black and a white theme set in Recursive Mono, free on every plan.
- **Real debugging:** breakpoints, conditional breakpoints, logpoints, stepping and watches for JavaScript and TypeScript.
- **SQL with DuckDB:** import a CSV and query it locally, with a result grid, column profiles and exports.
- **HTTP client:** requests, a foldable JSON response tree, timing, captures, assertions and pipelines.
- **AI you control (Pro):** explain an error with a local model or your own endpoint, and see the exact payload before anything is sent.
- **Local first:** your code stays on your device, and telemetry is off until you opt in.

## Install

**macOS desktop app** — Homebrew cask (Apple Silicon and Intel):

```bash
brew install --cask johnny4young/tap/lingua
```

For a given version, the cask installs the same signed and notarized
`lingua.app` as the `.dmg`. The community tap can lag the latest GitHub Release;
check `brew info --cask johnny4young/tap/lingua` for its current version or use
the release download below. Homebrew places the app in `/Applications`; it does
not install the headless terminal command.

**macOS command-line interface** — Homebrew formula:

```bash
brew install johnny4young/tap/lingua-cli
lingua --help
```

The formula downloads the checksum-pinned CLI artifact directly from the
GitHub Release, configures Node 26, and installs Bash, Zsh, and Fish
completions automatically. It does not invoke npm. Other install channels can
run `lingua completion` for a detected-shell setup assistant. Check
`brew info johnny4young/tap/lingua-cli` before assuming the tap matches the
latest GitHub Release.

**Any platform** — the signed macOS builds, the Windows installer, and the Linux
AppImage are attached to the
[latest GitHub Release](https://github.com/johnny4young/lingua/releases/latest)
next to `SHA256SUMS.txt`, so you can verify exactly what you downloaded. macOS
builds are Developer ID signed and notarized. The Windows installer is not
Authenticode signed yet, so SmartScreen shows a warning you have to accept.

**Nothing to install** — the browser build runs at
[app.linguacode.dev](https://app.linguacode.dev), with Go and Rust disabled
because those toolchains do not exist in a browser.

## Pricing and licensing

Lingua is distributed under the Fair Source **[FSL-1.1-MIT](./LICENSE)** license (Functional Source License, Version 1.1 — converts to MIT two years after each release). The repository is public so the community can read, build, audit, and contribute; competing commercial products or services are restricted under FSL-1.1-MIT. The public checkout and download surface is live at [`linguacode.dev`](https://linguacode.dev).

Public tiers:

- **Free** — core multi-language runner and utilities for non-competing local use under `LICENSE`.
- **Monthly** ($5/month) — paid subscription unlocking the full feature set.
- **Pro** ($39 once through March 15, 2027, regularly $59) — a perpetual paid entitlement that never expires, with 12 months of included updates and no recurring subscription; renewal is optional if you want later releases.
- **Team** ($7/seat/month) — paid entitlements with seat management and invoicing.
- **Education** — free, renewable, in-app verification for verified students and educators.

A 14-day Pro trial is available without a credit card from Settings → Account → License.

The public pricing summary lives at [`linguacode.dev/pricing`](https://linguacode.dev/pricing) (canonical surface) and mirrors [`docs/press-kit/pricing-one-pager.md`](./docs/press-kit/pricing-one-pager.md) for in-repo reference.

## Who it is for

- Developers juggling JavaScript, TypeScript, Python, Ruby, Go, and Rust snippets across Slack, Stack Overflow answers, and interview prep.
- Teachers and students who want a single offline-capable multi-language sandbox that runs on laptops without per-language CLI setup.
- Teams who need a lightweight, reviewable, commercial-licensed alternative to web-hosted playgrounds for proprietary code.

## Lingua at a glance

These are captures of the real app from reproducible runs, not design mockups. The website presents the current journeys in English and Spanish and labels each one by platform and tier.

<table>
  <tr>
    <td width="50%"><img src="website/public/screenshots/tour/sql-workspace.png" alt="SQL workspace with a local DuckDB explorer, a formatted aggregate query, a result table and column statistics" /><br /><strong>SQL workspace</strong> — a local DuckDB database with an explorer, result grid and column statistics.</td>
    <td width="50%"><img src="website/public/screenshots/tour/http-workspace.png" alt="HTTP workspace with a GET request, query parameters and a foldable JSON response" /><br /><strong>HTTP workspace</strong> — requests, query parameters and a foldable JSON response.</td>
  </tr>
  <tr>
    <td width="50%"><img src="website/public/screenshots/tour/ai-explain.png" alt="Explain panel beside a failed JavaScript run with the failing line marked and a proposed fix" /><br /><strong>AI explain</strong> — opens beside your code, with a fix you apply and run again.</td>
    <td width="50%"><img src="website/public/screenshots/v1.0/debugger-en.png" alt="JavaScript debugger paused at a conditional breakpoint with step controls, watches and locals" /><br /><strong>Debugger</strong> — breakpoints, stepping, watches, locals and call stacks.</td>
  </tr>
  <tr>
    <td width="50%"><img src="website/public/screenshots/v1.0/notebook-en.png" alt="Reactive notebook with refreshed dependent JavaScript cells" /><br /><strong>Reactive notebooks</strong> — explicit stale-state tracking and replay across languages.</td>
    <td width="50%"><img src="website/public/screenshots/v1.0/project-tests-en.png" alt="Tests tab with Vitest results grouped by file and one failing test showing its assertion" /><br /><strong>Project tests</strong> — per-test results by file, and one file or one test run again.</td>
  </tr>
  <tr>
    <td width="50%"><img src="website/public/screenshots/v1.0/http-pipeline-en.png" alt="Named HTTP pipeline with a request step and stop-on-failure control" /><br /><strong>HTTP pipelines</strong> — requests, live transports, captures, assertions and repeatable flows.</td>
    <td width="50%"><img src="website/public/screenshots/v1.0/project-terminal-en.png" alt="Project terminal active inside a synthetic polyglot checkout" /><br /><strong>Project terminal</strong> — an explicit local-shell boundary rooted in the approved project.</td>
  </tr>
  <tr>
    <td width="50%"><img src="website/public/screenshots/v1.0/local-mcp-en.png" alt="Active loopback-only local MCP server with a masked session token and read-only trust guarantees" /><br /><strong>Local MCP</strong> — a project-scoped, read-only doorway for trusted AI clients.</td>
    <td width="50%"><img src="website/public/screenshots/tour/utilities.png" alt="JSON formatter utility with a pretty-printed payload and a tree view" /><br /><strong>Developer utilities</strong> — 31 panels for JSON, regex, JWT, Base64, timestamps, colors and more.</td>
  </tr>
</table>

## At a glance: Desktop vs Web vs CLI

| Capability | Desktop (Free) | Desktop (Pro) | Web (`app.linguacode.dev`) | CLI (`@linguacode/cli`) |
| --- | --- | --- | --- | --- |
| **JS / TS / Python / Ruby** | Worker, Node, Deno, Bun, Browser Preview, Pyodide, Ruby WASM/system | Same + unlimited tabs & snippets | Worker, Browser Preview, Pyodide, Ruby WASM | `lingua run` (Node 26) |
| **Go & Rust** | — | Local `go` → WASM & native `rustc` + `gopls` / `rust-analyzer` | — | — |
| **Debugger & Timeline** | JS/TS + Python/Go/Rust gutter stepping; 20-step Record run | Full Timeline + trace beside Console | JS/TS debugger; 20-step Record run | — |
| **SQL & Databases** | Native DuckDB + 3 saved DB connections (PG/MySQL/MSSQL/CH/SQLite/Turso/Neon/D1) | Unlimited connections + `remote()` cross-source joins + Vega-Lite charts | DuckDB-WASM + tab-scoped Turso/Neon | `lingua project check` |
| **HTTP Workspace** | Requests, SSE/WS, environments, assertions, cURL/Postman/Bruno import | Same + unlimited saved workflows | Browser fetch/WS (CORS-bound) | `lingua http run` |
| **Notebooks & Utilities** | 31 utilities + 3-step pipelines | Multi-cell TS/Python/SQL notebooks (`as <var>`) + 50-step pipelines + AI (BYOK) | 31 utilities + `#share=v1` links | `lingua utility`, `lingua capsule` |
| **Project Tools** | Project tests, integrated terminal, Local MCP (read-only) | Same | Browser File System Access API | CI validation & replay |

## Current capabilities

- Desktop app (Electron + Vite + React 19 + TypeScript, packaged with electron-builder and auto-updating from GitHub Releases) and a parallel web build for browser-based usage.
- Monaco-powered editor with tabs, templates, an answer column with each line's result beside the code, magic-comment value surfacing (with `// @` completions and hover docs), inline per-line timing via `// @time` (each top-level statement shows its wall-clock duration, slowest line highlighted), command palette with a Cmd+; recent-commands stack, quick open, project-wide search, and snippet library.
- **JavaScript and TypeScript debugger**: click-to-toggle pause, conditional, or logpoint markers in the Monaco gutter; step over/into/out, inspect locals and call stacks, and keep watch expressions refreshed at every pause. While paused, each frame on the stack answers on the line it is running, a value that changed since the last pause shows the old one struck through, and the answers header names the paused frame. Conditions, watches, and `{expression}` log placeholders run through a bounded data-only interpreter rather than `eval` or `Function`. The desktop app also debugs Python (`pdb`), Go (Delve), and Rust (`lldb-dap`) through the same gutter, stepping, locals, call stack, and watches when the host debugger is installed.
- **Smart paste**: pasting a share link, run capsule, cURL command, stack trace, or large JSON offers a one-click import to the right surface — and single values (JWT, UUID, color, Unix timestamp, cron expression, Base64, JSON snippets) offer to open pre-loaded in the matching developer utility.
- **No-backend share links**: the share button in the dock (under **More dock actions** on a narrow dock) encodes one bounded tab as a gzip-compressed, base64url URL fragment under `https://app.linguacode.dev/#share=v1.…`. The recipient previews and opens it locally; no database, upload, file path, environment value, license token, or execution result is included.
- **Run Capsules**: portable, redacted JSON captures of a run (source, output, input, environment) with confirm-first import, a Pro capsule browser with compare, and one-click export to a self-contained syntax-highlighted HTML document. When a run needs a few related files, Capsule Workspaces package explicitly selected open text tabs behind an exact-source privacy review and reopen them inertly, with no backend or filesystem crawl. Import checks every attached file against its recorded SHA-256 locally and marks each one verified, mismatched, or not verified in the preview before anything opens.
- **Copy reference / Copy with context**: copy an explicitly selected editor range as a relative file reference or a fenced snippet with that reference. These Free actions also work on the modified side of a diff and never copy hidden file contents or absolute paths.
- **AI assistance (Pro, bring-your-own-key)**: an opt-in, local-first assistant that never sends anything without an explicit action and an exact-payload preview. Explain selected editor code or any failing surface (notebook cell, editor console, SQL query, HTTP request) with streaming answers, follow-up questions, and runtime-aware fixes; Apply & re-run applies a suggested fix behind a diff preview and re-runs; Ask AI turns natural language into SQL using only the live schema (never rows). Point it at a local model (Ollama / LM Studio) so code never leaves the machine, or at any OpenAI-compatible endpoint — Lingua ships no default key or endpoint and makes no background calls.
- **Notebook mode**: literate, multi-cell notebooks running TypeScript, Python (a persistent per-notebook kernel that shares imports and variables across cells), and SQL on the shared DuckDB engine (including `as <var>` bindings that pass SQL results into subsequent JS/TS/Python cells and no-code Vega-Lite **Chart** views); edits mark affected executed cells stale across languages, preserve old output, and refresh only on an explicit replay; homogeneous arrays render as tables; lossless export/import supports native `.linguanb` and Jupyter `.ipynb`.
- **Confirm-first playground import**: paste a TypeScript Playground share link to decode it locally, or a Go Playground link to fetch only its official bounded plain-text source. Lingua shows the code before creating a tab, sends no URL or source through telemetry, rejects redirects and unsupported providers, and documents the exact network contract in the [import guide](./docs/IMPORTING.md).
- **SQL workspace**: a local DuckDB query workspace — native DuckDB (`@duckdb/node-api`) on desktop with WASM fallback, and DuckDB-WASM on web — plus saved Postgres, MySQL, SQL Server, ClickHouse, SQLite, Turso, Neon, and Cloudflare D1 connections on desktop (with Test connection, a production write guard, `.duckdb` files, read-only Parquet/CSV folder mounts, and cross-source `remote('<connection>', 'SELECT ...')` joins), and tab-scoped Turso and Neon in the browser. Includes query tabs (scratches and saved queries in folders), split Run (statement under the cursor, selection, all statements with a result per statement, Explain plan), cooperative Cancel, local run History, a Monaco SQL editor, an Explorer (schemas, tables, views, macros, row counts, typed columns) with autocomplete, CSV/JSON/Parquet import with column mapping, a virtualized typed result grid (Load more past the row window, filters and column picker with view-as-SQL, value viewer for JSON and BLOBs, foreign-key links, column rail with histograms, no-code Vega-Lite **Chart** view, and one-click **Query in SQL** from HTTP responses), a Profile tab through DuckDB `SUMMARIZE`, opt-in OPFS persistence, and Export full result… (CSV, TSV, JSON, NDJSON, Markdown, SQL INSERT, XLSX, Parquet; Save as table, Copy to Local as table, Send to Python tab, Save as run capsule).
- **Run Ledger**: an opt-in, local, queryable history of your manual runs, stored in the same DuckDB database the SQL workspace uses (schema `lingua_ledger`) so your history *is* a table you can query. Source code never touches the database — only a SHA-256 hash and run metadata; stdin, stdout/stderr, error text, and tab names are never stored; Free keeps 7 days and paid tiers keep everything, with one-click Clear (drops the schema) and Export (every table as JSON). Off by default; enable it in Settings → Privacy.
- **HTTP workspace**: compose HTTP requests, open bounded SSE/WebSocket sessions, and run named sequential request pipelines with reusable secret-aware `{{variable}}` environments. Response captures chain values into later steps, assertions can stop a pipeline, and cURL/Postman plus Bruno file/folder import stay local; see the [import guide](./docs/IMPORTING.md). Desktop networking uses an SSRF-guarded, DNS-pinned proxy with per-redirect checks and an explicit private-host opt-in. Copy-as-code supports cURL, `fetch`, `axios`, and Python `requests`.
- Built-in runners for JavaScript, TypeScript, Python (Pyodide), Go (compiled locally to WASM), Rust (`rustc` native subprocess on desktop), and Ruby (hybrid: bundled `@ruby/wasm-wasi` worker everywhere, system `ruby` subprocess on desktop when preferred) — with a live download counter while a WASM runtime boots and actionable install-and-retry guidance when a native toolchain is missing.
- **Desktop Node runtime**: switch any JavaScript or TypeScript tab to the local Node runtime for the full standard library (`fs`, `path`, `http`) and `require()` of every package already installed in the project's `node_modules` — the runner walks up from a saved tab's directory to find it. Node is spawned directly (never through a shell) with an allow-listed environment, a parent-owned timeout, and capped output; both ESM and CJS are detected from the file extension, the source syntax, and the nearest `package.json#type`.
- **Project test runner (desktop)**: the Tests dock tab (the **Tests** row under the Explorer tree, or the Command Palette) autodetects Vitest, Jest, Pytest, Go, and Cargo suites, lists every test by file with Run file and Run this test, and opens a failed test at its assertion with expected against received. Main revalidates the approved project root immediately before a fixed no-shell spawn, filters inherited environment variables, caps output, and enforces a five-minute timeout; the first run makes the unsandboxed local-code boundary explicit.
- **Integrated project terminal (desktop)**: open up to 4 concurrent interactive system shells per project from the Explorer, Command Palette, or the results dock, with scrollback search (`Cmd/Ctrl+F`) and live theme/typography synchronization. Each shell starts only after explicit confirmation in the approved project root, uses a filtered environment, retains a bounded in-session transcript, and stops with the project, renderer, or app. The root is a starting directory rather than a sandbox, so the UI makes the user's full OS permissions explicit; web does not advertise the unavailable bridge.
- **Local MCP server (desktop)**: connect a trusted AI client to only the project you explicitly opened. The loopback-only endpoint uses an ephemeral session token and exposes four bounded, read-only tools for project metadata, visible-file listing, UTF-8 reads, and literal search; secret-like and binary paths stay blocked, and closing the project or app revokes the server.
- Validate-only modes for JSON, YAML, `.env`, CSV, Dockerfile, `.editorconfig`, `.gitignore`, `Makefile`; view-only handling for TOML and INI/config files.
- 31 focused developer-utility panels (JSON, regex, Base64/URL/UUID/hash/timestamp/JWT, color, diff, beautify/minify, case/encoding, QR, Lorem, mock data, SVG→CSS, HTML→JSX, cURL→code, YAML↔JSON, JSON↔CSV, Markdown preview, SQL formatter, utility pipelines) reachable from the command bar, the Utilities tile on Start, or Cmd/Ctrl+K — and detachable into standalone pop-out windows on desktop (or `?utility-popout=<id>` on web).
- Format-on-save via Prettier (JS/TS/JSON/CSS) plus desktop-only gofmt, rustfmt, and Python formatters (ruff preferred, black fallback).
- Lingua Ink (the default for new installs) and Lingua Paper theme packs, free on every plan with Recursive Mono as the editor font; curated developer fonts with a ligature toggle, theme presets with versioned JSON export/import, persisted resizable shell layout with a compact-shell drawer for narrow widths, a one-keystroke presenter mode (Cmd+Alt+P) that hides the chrome and enlarges the fonts for demos, and a What's New overlay backed by [`CHANGELOG.md`](./CHANGELOG.md).
- Built-in guided onboarding tour, a practice Recipes library (JavaScript, TypeScript, and Python) with real Run + Test execution, rotating platform-aware tips on empty surfaces, customizable keyboard shortcuts with preset switching and JSON export/import, and `lingua://` deep links for `open`, `new`, and `snippet` entry points.
- Commercial license-key infrastructure: Ed25519-signed offline-verifiable tokens, renderer store with active/grace/invalid states, and entitlement-based feature gating. Free includes 3 open tabs, 5 saved snippets, 3 saved database connections (desktop), JavaScript/TypeScript/Python/Ruby, every single-shot developer utility, the Ink, Paper and Classic theme packs, and slices of Pro features: utility pipelines run their first 3 steps, a Record run keeps its last 20 timeline steps, and Recent runs lists the last 3 runs. Pro unlocks unlimited tabs, snippets and saved database connections, Go and Rust, notebooks, the capsule browser with Compare and export, every recorded step and the Record-run trace beside the Console, the extra themes and fonts, the bring-your-own-key AI assistance, and the utility workflows (pipelines of up to 50 steps, history that persists across reloads, and clipboard-on-focus automation).
- Opt-in privacy-respecting telemetry and crash reporting, off by default, with an explicit allow-list redactor (never user code or file paths) and build-level kill switches.

## Runtime model

- JavaScript and TypeScript run in renderer workers by default; Monaco diagnostics target the same ES2022 + Web Worker contract used by execution. Each JS/TS tab can switch runtime mode: Browser preview (sandboxed iframe with a DOM) everywhere, or the host Node, Deno, or Bun on desktop.
- Python runs through Pyodide in both the desktop app and the web build.
- Go is compiled to WebAssembly through the desktop IPC bridge and a local Go toolchain.
- Rust is compiled and executed natively through the desktop IPC bridge and a local Rust toolchain.
- Ruby is hybrid: a bundled `@ruby/wasm-wasi` worker runs everywhere, and the desktop app can dispatch to the system `ruby` instead (Settings → Languages → Ruby runtime: auto / system / wasm).
- Project test suites run only in the desktop app through capability-scoped main-process IPC; the web build does not expose a host-process bridge.
- The integrated terminal runs only in desktop through an owner-bound pseudoterminal; it starts in the approved project root but remains the user's real unsandboxed shell.
- Local SQL runs on native DuckDB (`@duckdb/node-api`) by default in the desktop app (with DuckDB-WASM fallback) and on DuckDB-WASM in the web build (fetched from the download mirror); the same engine backs the SQL workspace and notebook SQL cells. See [`docs/SQL_LOCAL_NATIVE_ADR.md`](./docs/SQL_LOCAL_NATIVE_ADR.md).
- Database connections run in the desktop app, where a separate SQL host process talks to Postgres, MySQL, SQL Server, ClickHouse, SQLite, Turso, Neon and Cloudflare D1 (the last three over HTTPS with Lingua's own small clients); in the browser, Turso and Neon open for the tab only, with the token kept in memory. On desktop, passwords stay in the system keychain or in memory, read-only is enforced by the server, and production writes need the typed connection name. The SQL Explorer browses a connection's schema as you open it, and Format, autocomplete and Ask AI follow its dialect. Connections can go through an SSH tunnel with jump hosts, checking host keys against ~/.ssh/known_hosts. A Connections manager groups and searches them, imports TablePlus, DBeaver, DataGrip and project .env connections without passwords, and exports JSON without secrets.
- AI assistance talks only to the endpoint you configure — a local model or any OpenAI-compatible provider — with an explicit, per-invocation payload preview; nothing is sent in the background and Lingua ships no default key or endpoint.
- The web build stubs Go and Rust execution because local toolchains are not available in the browser.

For deeper architecture detail and the per-capability execution-class decision, see [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) and [`docs/CAPABILITY_MATRIX.md`](./docs/CAPABILITY_MATRIX.md).

## Use Lingua from the terminal

The desktop app is the fastest place to explore. The `lingua` CLI is the part
you reach for after an experiment becomes repeatable: format JSON in a pipe,
run a trusted script, validate a Run Capsule in CI, or replay a captured run
without starting Electron.

```bash
# Transform stdin with the same utility adapter used by the app
echo '{"name":"Lingua","ready":true}' | lingua utility json-format

# Run a local file; everything after -- belongs to your program
lingua run ./scripts/check.ts --timeout 60000 -- --verbose

# Validate a Run Capsule without executing its source
lingua capsule validate ./run.capsule.json --json

# Check committed .lingua/http and .lingua/sql project files or run an HTTP request in CI
lingua project check
lingua http run ./.lingua/http/health.json
```

Install it with Homebrew on macOS; this also installs and wires Node 26:

```bash
brew install johnny4young/tap/lingua-cli
lingua --help
```

Or install it from npm on any Node-supported platform — the package is
dependency-free and needs Node 26:

```bash
npm install -g @linguacode/cli
lingua --help
```

Or run it once without installing:

```bash
npx @linguacode/cli utility json-format
```

Every stable release also attaches standalone
`lingua-cli-v<version>-linux-x64.tar.gz` and `-windows-x64.tar.gz` archives to
the [GitHub Release](https://github.com/johnny4young/lingua/releases/latest).
Those x64 binaries run utilities and validate Capsules without a separate Node
installation; executing or replaying JavaScript or TypeScript still requires
Node.js 26 on `PATH`. Contributors can build and link from this repository
instead:

```bash
pnpm install
pnpm run build:cli
pnpm link --global
lingua --help
```

The CLI runs locally and does not load the desktop UI. Code launched through
`lingua run` still has your operating-system permissions, so run only source
you trust or place the CLI inside your own sandbox. See the
[human CLI guide](https://linguacode.dev/cli) for task-based walkthroughs,
search, examples, and troubleshooting, or [`docs/CLI_USAGE.md`](./docs/CLI_USAGE.md)
for the exact command and exit-code contract.

### Verify AI-generated code with an agent

This repository is also an Agent Plugins 1.0 package and a native Claude Code
marketplace. Its portable
[`lingua-verify` skill](./skills/lingua-verify/SKILL.md) teaches compatible
agents to use the existing CLI's stable JSON and exit codes instead of guessing
whether generated code worked. It adds no MCP server, hook, credential, or
automatic installer.

The skill can run a trusted file or project, validate a Run Capsule without
executing it, replay a trusted Capsule, or apply one of Lingua's pure developer
utilities. It reports missing runtimes, timeouts, truncation, non-zero exits,
and output drift as evidence rather than hiding them. Read the
[agent integration guide](./docs/AGENT_INTEGRATION.md) for VS Code, Codex, and
Claude Code setup—including Claude's managed install/update/uninstall
lifecycle—plus the full execution boundary.

## Repository layout

Both web surfaces build and deploy **from this repo** to Cloudflare Pages (two separate deploys, two Pages projects):

- **Web app** → [app.linguacode.dev](https://app.linguacode.dev): the Vite `dist/web` build, deployed by [`.github/workflows/deploy-web.yml`](./.github/workflows/deploy-web.yml) (Cloudflare Pages project `lingua-app`).
- **Marketing site** → [linguacode.dev](https://linguacode.dev): a standalone Astro package under [`website/`](./website), deployed by [`.github/workflows/deploy-website.yml`](./.github/workflows/deploy-website.yml) (Cloudflare Pages project `lingua-web`).

## Requirements

| Dependency     | Version | Notes                                                          |
| -------------- | ------- | -------------------------------------------------------------- |
| Node.js        | 26      | Required for local development, tests, and builds (`.nvmrc`)   |
| pnpm           | >= 11   | Package manager (`corepack enable` picks the pinned version)   |
| Go             | >= 1.21 | Required only for desktop Go execution                         |
| Rust (`rustc`) | stable  | Required only for desktop Rust execution                       |
| Ruby           | any     | Optional — desktop system-Ruby mode; the bundled WASM runtime needs nothing |

## Quickstart

```bash
git clone https://github.com/johnny4young/lingua.git
cd lingua
pnpm install
pnpm run dev:desktop
```

Common commands:

```bash
pnpm run dev:web          # browser-only iteration
pnpm run dev:desktop      # real Electron app + renderer dev server
pnpm run dev:web:pro      # web build with throwaway dev license token printed
pnpm run dev:desktop:pro  # desktop build with throwaway dev license token printed
pnpm run smoke:desktop    # repeatable Electron smoke across the native runtime matrix (JS, TS, Python, Go, Rust)
pnpm run build:web        # static web build for app.linguacode.dev
```

Full contributor workflow — quality checks, i18n contributor flow, UI smoke against the web preview, desktop launcher flags, packaged-app smoke variants, build commands, automation/delivery — lives in [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md).

End-user reference — keyboard shortcuts, `lingua://` deep links, plugin manifest format, browser-only limitations, browser file access, update behavior — lives in [`docs/USAGE.md`](./docs/USAGE.md).

### Windows contributors: enable symlinks before cloning

`CLAUDE.md` is a git symlink (`mode 120000`) that points at `AGENTS.md`. Linux and macOS follow it transparently. Windows needs one-time setup so git materializes it as a real symlink instead of a text file containing the word `AGENTS.md`:

1. Enable **Developer Mode** (Settings → Privacy & security → For developers → Developer Mode on).
2. `git config --global core.symlinks true` before `git clone`.

Without this, `CLAUDE.md` still works as a pointer — it just shows up as a regular text file containing `AGENTS.md`. Edit `AGENTS.md` in either case; never edit the symlink.

## Where to read next

Contributor and operator entry points:

- [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md) — clone/install, dev/test/smoke/build commands, Pro testing, automation/delivery.
- [`docs/USAGE.md`](./docs/USAGE.md) — keyboard shortcuts, deep links, plugin manifest format, browser-only limitations, update behavior.
- [`docs/CLI_USAGE.md`](./docs/CLI_USAGE.md) — headless commands, flags, JSON output, exit codes, and CI patterns.
- [`AGENTS.md`](./AGENTS.md) — canonical guidance for any agent (Claude Code, Cursor, Codex, Aider) working in this repo. `CLAUDE.md` is a symlink pointing to it.
- [`RELEASE.md`](./RELEASE.md) — release operator checklist (preconditions, release steps, validation gate, rollback plan).

Architecture and decision records:

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — process model, IPC filesystem bridge, watch-state, project lifecycle.
- [`docs/CAPABILITY_MATRIX.md`](./docs/CAPABILITY_MATRIX.md) — which execution class owns each capability today, with promotion rules.
- [`docs/README.md`](./docs/README.md) — full ADR index (build system, debugger, env vars, language packs, Tauri spike, Vim mode, runtime assets).
- [`src/renderer/README.md`](./src/renderer/README.md) — renderer folder map, state ownership, styling rules.

Public-release and security:

- [`docs/PUBLIC_RELEASE_CHECKLIST.md`](./docs/PUBLIC_RELEASE_CHECKLIST.md) — public-source release checklist and repository hygiene gates.
- [`docs/RELEASE_SECURITY.md`](./docs/RELEASE_SECURITY.md) — public-release security sign-off checklist.
- [`SECURITY.md`](./SECURITY.md), [`PRIVACY.md`](./PRIVACY.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) — public security reporting, privacy posture, contribution rules, runtime dependency notices.

Launch and product collateral:

- [`docs/press-kit/`](./docs/press-kit/) — bilingual product descriptions, pricing reference, founder bio, and launch-channel drafts.
- [`docs/seo-pages/`](./docs/seo-pages/) — SEO landing page scaffolds (seven language-intent pages) consumed by `linguacode.dev`.
- [`docs/lessons/`](./docs/lessons/) — first-slice guided lesson scaffolds (en + es).

## Glossary

Project-specific acronyms used throughout this repository:

- **ADR** — Architecture Decision Record. Markdown files under [`docs/`](./docs/) that capture the _why_ behind a design choice (e.g. [`docs/RUNTIME_MODES_ADR.md`](./docs/RUNTIME_MODES_ADR.md)).
- **IPC** — Inter-Process Communication. Electron's main ↔ renderer message bridge that backs the filesystem, language toolchains, and license verification. See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).
- **WASM** — WebAssembly. The bytecode format used to run Go through the desktop bridge and to host the Python (Pyodide) runtime in both desktop and web builds.
- **JWT** — JSON Web Token. A token format several developer utilities decode. Lingua's own license tokens are not JWTs: they are a two-part `payload.signature` string (both base64url) signed with Ed25519 and verified offline.
- **JWK** — JSON Web Key. Public-key encoding embedded at build time (`VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK`) and used by the renderer to verify those tokens.
- **SEO** — Search Engine Optimization. Discoverability scaffolding for the language-intent landing pages under [`docs/seo-pages/`](./docs/seo-pages/), consumed by [linguacode.dev](https://linguacode.dev).

## License

Lingua is distributed under **[FSL-1.1-MIT](./LICENSE)** (Functional Source License, Version 1.1 — converts to MIT two years after each release). You can read, build, modify, and redistribute the source for any non-competing purpose; competing commercial products or services are restricted under `LICENSE`. Packaged paid tiers are available at [`linguacode.dev`](https://linguacode.dev).
