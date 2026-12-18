---
title: Languages and runtimes
description: Bundled vs. native runtimes, Go and Rust toolchains, Node/Deno/Bun selection, scratchpad npm packages, and Web vs. Desktop differences.
order: 6
section: guide
keywords: [languages, runtimes, javascript, typescript, python, ruby, go, rust, node, deno, bun, pyodide, wasm, npm, gotoolchain]
---

Lingua runs **6 languages**: JavaScript, TypeScript, Python, Ruby, Go, and Rust. Four work out of the box with bundled runtimes; Go, Rust, and optional host runtimes delegate to the toolchains installed on your machine.

## Runtime matrix

| Language | Tier | Default runtime | Optional native runtimes (Desktop) | Debugger |
| --- | --- | --- | --- | --- |
| JavaScript | Free | Bundled Worker | Node.js, Deno, Bun, Browser preview | Yes |
| TypeScript | Free | Bundled Worker | Node.js, Deno, Bun, Browser preview | Yes |
| Python | Free | Bundled Pyodide (WASM) | — | Yes |
| Ruby | Free | Bundled Ruby WASM (`auto`) | System Ruby | No |
| Go | Pro | Local `go` binary (Desktop) | Respects `GOTOOLCHAIN` | Yes (`dlv`) |
| Rust | Pro | Local `rustc` binary (Desktop) | Edition Auto / 2021 / 2024 | Yes (`lldb-dap`) |

> **Web vs. Desktop:** JavaScript, TypeScript, Python, and Ruby run in both the browser build (`app.linguacode.dev`) and the desktop app. Go, Rust, Node.js, Deno, Bun, system Ruby, and local filesystem watching are **Desktop-only**.

## Choosing a runtime per tab

Click the language and runtime chip in the command bar to switch language or pick another engine for the current tab:

- **JavaScript / TypeScript:** Stay on the fast in-app Worker for inline answers and `lingua.display(...)`, pick **Browser preview** for live HTML/DOM previews (with configurable auto-refresh), or switch to **Node.js**, **Deno**, or **Bun** on Desktop when you need host APIs or native modules.
- **Ruby:** In `auto` mode, Lingua uses system Ruby when available and silently falls back to its bundled WASM runtime when system Ruby is missing.

## Go and Rust configuration (Desktop)

Lingua searches your desktop `PATH` and standard install directories (`/usr/local/go/bin`, `~/go/bin`, `~/.cargo/bin`, Homebrew, `/snap/bin`, Program Files) automatically.

- **Custom binary path:** If `go` or `rustc` lives in a non-standard folder (e.g. a version manager), open **Settings → Languages** and use **Choose binary…** (or click **Detect again** in the Console). You do not need to restart Lingua.
- **Go toolchain version:** Lingua derives the `go X.Y` directive from your installed Go binary instead of pinning an old version. To target a specific Go version, set `GOTOOLCHAIN` (for example `go1.24.5`) in **Settings → Environment**.
- **Rust edition:** **Settings → Languages → Rust edition** defaults to **Auto** (`2024` on `rustc` 1.85+, `2021` on older toolchains). Set it explicitly to `2021` or `2024` for Run, Debug, and Format.
- **Debuggers:** Install Delve (`go install github.com/go-delve/delve/cmd/dlv@latest`) for Go and an LLVM package providing `lldb-dap` (or Xcode Command Line Tools on macOS) for Rust.

## Packages and dependencies

- **Scratchpad npm cache (Desktop JS/TS):** Unsaved JS/TS scratchpads — or folders without a `package.json` — can install ad-hoc npm packages (including version ranges like `zod@~3.23`) from the **Dependencies** panel or **Settings → Languages**. Packages install with `--ignore-scripts` into Lingua's isolated cache without modifying your working directory, and project `node_modules` always take precedence.
- **Python packages:** Install pure-Python wheels via the Dependencies panel (backed by `micropip` in Pyodide). Installing new packages requires network access; cached wheels stay available offline.
- **Protected folders:** Native package installs and npm installs are refused inside protected OS/system directories.

## Run policy and auto-log

Configure when Scratchpad runs automatically under **Settings → Editor → Run policy**:

- **On keystroke** (500 ms debounce — default for JS/TS)
- **On pause** (1 s pause — default for Python)
- **Manual** (default for Go, Rust, and any file opened from a project folder)
