---
title: Getting started
description: Install Lingua, run a first snippet, and learn which languages need local toolchains.
order: 1
section: start
keywords: [install, download, setup, first snippet, toolchains, offline, go, rust, python, ruby]
---

Lingua is a desktop-first multi-language code runner. JavaScript, TypeScript,
Python, and Ruby runtimes are bundled in one Monaco-powered window. Go and Rust
need their separate local toolchains before you can run them.

## Install

Head to [linguacode.dev/releases](/releases) and grab the build for your platform. Every release ships:

- macOS — Apple Silicon and Intel dmg installers; updater zips stay attached as metadata.
- Windows — x64 and arm64 NSIS `.exe` installers. Preview builds may be unsigned and show SmartScreen.
- Linux — an x86_64 AppImage.

Verify the download against `SHA256SUMS.txt` if you want a paranoid double-check:

```sh
shasum -a 256 -c SHA256SUMS.txt
```

## Your first snippet

Open Lingua. The first launch opens `welcome.js`, a short JavaScript file. Replace it with this:

```js
const x = 1 + 2; console.log(x);
```

Hit `Cmd/Ctrl+Enter`. Answers line up in the column beside each line, and the output lands in the Console below the editor.

Close every tab and Start takes the editor's place: a one-line prompt that answers a line of JavaScript when you pause, your last session's tabs with the answer each one left, a scratch file in any language, and the templates.

For an error-and-recovery exercise followed by a reviewed file handoff, follow
the [reproducible run walkthrough](/docs/reproducible-run). This first example
needs no network request.

## Switch language

Click the language chip in the command bar and pick another language. Your tab is replaced with a real, runnable starter snippet for that language. JavaScript, TypeScript, Python, and Ruby work on every install — they're shipped runtimes inside Lingua.

Go and Rust delegate to the toolchains you already have on your machine. If `go version` or `rustc --version` works in your terminal, Lingua will pick them up automatically.

## Native toolchains

JavaScript, TypeScript, Python, and Ruby ship with Lingua. Desktop-native modes use
the toolchain installed on your machine:

- **Go:** install the current stable release from [go.dev/dl](https://go.dev/dl/), then confirm `go version` works. For Debug mode, also run `go install github.com/go-delve/delve/cmd/dlv@latest` and confirm `dlv version` works.
- **Rust:** install through [rustup.rs](https://rustup.rs/), then confirm `rustc --version` works. For Debug mode, install an LLVM package that provides `lldb-dap`; on macOS, Xcode or Xcode Command Line Tools should make `xcrun --find lldb-dap` succeed.
- **Node.js:** install an active LTS release from [nodejs.org](https://nodejs.org/en/download), then confirm `node --version` works.
- **Deno:** install from the [official Deno guide](https://docs.deno.com/runtime/getting_started/installation/), then confirm `deno --version` works.
- **Bun:** install from the [official Bun guide](https://bun.sh/docs/installation), then confirm `bun --version` works.
- **Ruby:** install a supported Ruby from [ruby-lang.org](https://www.ruby-lang.org/en/documentation/installation/), then confirm `ruby --version` works. Lingua's automatic Ruby mode can keep using its bundled WASM runtime when system Ruby is unavailable.

After installing Go or Rust, use **Detect again** in the Console. Lingua also
looks in the usual install folders, and if the binary lives somewhere else,
**Choose binary…** points it at `go` or `rustc`. For Node.js, Deno, Bun and
system Ruby, use **Retry detection**; if detection still fails, make sure the
binary is available on the `PATH` inherited by desktop applications. You do not
need to restart the app.

## Keep it fast

A handful of shortcuts that make Lingua disappear:

- `Cmd/Ctrl+P` — go to file (Quick Open)
- `Cmd/Ctrl+Shift+P` — command palette
- `Cmd/Ctrl+Enter` — run current tab
- `Cmd/Ctrl+,` — settings
- `Cmd/Ctrl+\` — show or hide the results dock
- `Cmd/Ctrl+K` — open Developer Utilities

Vim mode is opt-in — turn it on under Settings → Editor.

## What works offline

After installation, the desktop app can run local snippets with its bundled
JavaScript, TypeScript, Python, and Ruby runtimes without a network request.
Go and Rust use separate local toolchains; installing toolchains or project
dependencies may require a connection. Browser use needs an initial online
load and the required assets cached for later offline work. Features such as
HTTP requests and remote AI intentionally contact external services. Telemetry
is off by default; you can enable it in Settings.

## Where to next

- [Releases](/releases) — download artifacts for every platform plus checksums.
- [Pricing](/pricing) — the four tiers and what each one unlocks.
- [Privacy](/privacy) — what we collect (and what we don't).
- [Source on GitHub](https://github.com/johnny4young/lingua) — issues, discussions, the LICENSE file.
