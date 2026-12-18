---
title: Privacy, security, and AI boundaries
description: What stays on your device, how opt-in telemetry works, network guards for running code, AI consent previews, and read-only Local MCP.
order: 9
section: guide
keywords: [privacy, telemetry, security, redaction, keychain, ai, ollama, mcp, network guard, run ledger, secrets]
---

Lingua keeps your source code, project files, database rows, and input on your machine. Telemetry and crash reporting are **off by default**, and no AI prompt leaves your device until you review and approve it.

## What stays strictly local

- **Source code and snippets:** Stored locally in your workspace or app storage — never uploaded to Lingua servers.
- **Filesystem metadata:** File paths, folder trees, and Git diffs are never included in telemetry.
- **Input and clipboard:** Keystrokes and command history are never logged. Pro clipboard detection in Developer Utilities runs strictly in memory on your device and never persists or transmits the clipboard text.
- **Secrets:** On Desktop, AI API keys, database passwords, SSH passphrases, and secret HTTP variables are encrypted in your **OS keychain**. (On the web build, browsers do not provide an OS keychain, so secrets remain in local storage.)

## Opt-in telemetry and automatic checks

- **Telemetry (off by default):** If you opt in, Lingua sends only fixed event names (such as `runner.executed`) with redacted structural properties (language, status, OS, app version, tier, and a random per-launch session ID). Revoke anytime in **Settings → Privacy** to stop transmission and discard queued events immediately.
- **Crash reporting (opt-in):** Uses the same consent flow. Note that Electron minidumps may contain process memory from the moment of a crash.
- **Updates and licenses:** The desktop app checks GitHub Releases for updates; paid tiers periodically sync device slots against `licenses.linguacode.dev` using authorization headers (never tokens in URLs). Neither check transmits your code or project data.

## Guarding network access from running code

Under **Settings → Privacy → Network from running code**, control whether code running in the JavaScript/TypeScript Worker, Pyodide, or Ruby WASM can open outbound connections:

- **Allow** (default) — permits requests subject to standard CORS/runtime rules.
- **Ask** — pauses async `fetch` / `pyfetch` calls on the first request to each host and lets you allow or block that host for the current tab.
- **Block** — refuses `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, and `file:` reads from sandboxed runtimes and logs the blocked host in **Settings → Privacy → Recent activity**.

> **Scope note:** This is a best-effort guard for in-app runtimes, not an OS sandbox. Native host runtimes (Node.js, Deno, Bun, Go, Rust, system Ruby) run as ordinary local processes under your OS user permissions.

## AI consent preview and redaction (Pro)

AI features (**Explain error**, **Edit with AI**, **Ask AI** in SQL) stay inactive until you configure a provider in **Settings → Account → AI**:

- **Local · Ollama:** Sends requests only to `localhost` or `127.0.0.1` (Ollama, LM Studio, llama.cpp). Nothing leaves your machine.
- **My endpoint:** Sends requests to the OpenAI-compatible provider you configure using your own API key.
- **What gets sent:** Before every request, Lingua shows the exact payload after redacting secret-looking tokens, keys, and credentials. SQL **Ask AI** sends table/column names and types — **never row data**. Runtime variable values are excluded unless you explicitly check **Include runtime values**.

## Local MCP server boundary (Desktop)

Lingua's built-in **Local MCP server** lets compatible AI tools inspect your open workspace context safely:

- **Read-only by design:** Desktop MCP tools do **not** execute arbitrary code or modify files on your machine.
- **CLI separation:** If you grant an agent shell access to the separate `lingua` CLI, remember that `lingua capsule validate` is inert while `lingua capsule replay` executes code with your OS permissions. Read the [CLI AI agents guide](/cli/ai-agents) before wiring automated agents.

## Run Ledger (opt-in local history)

Enable **Run Ledger** in **Settings → Privacy** to log manual run metadata (language, status, duration, and SHA-256 source hash — never code or stdout) into your local DuckDB database under the `lingua_ledger` schema. Export or drop it anytime from **Settings → Privacy**.

See the full legal policy on the [Privacy page](/privacy).
