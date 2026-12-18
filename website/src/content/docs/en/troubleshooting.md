---
title: Troubleshooting and FAQ
description: Solutions for Windows SmartScreen, missing Go/Rust toolchains, Safe Mode recovery, save conflicts, license slots, and local AI CORS.
order: 10
section: guide
keywords: [troubleshooting, faq, smartscreen, go, rust, delve, lldb-dap, safe mode, crash, recovery, conflict, license, inotify, cors]
---

Answers to the most common installation, runtime, recovery, and licensing questions.

## Windows shows "Windows protected your PC" (SmartScreen)

The Windows installer is not EV code-signed yet, so Microsoft Defender SmartScreen displays a warning on first run.

1. Download `SHA256SUMS.txt` alongside the `.exe` from [Releases](/releases).
2. Verify the hash in PowerShell or Command Prompt:

```powershell
certutil -hashfile Lingua-2.6.0-win-x64.exe SHA256
```

3. Confirm the SHA-256 matches `SHA256SUMS.txt`, then click **More info → Run anyway** in the SmartScreen prompt.

## Lingua does not detect Go, Rust, Node, Deno, or Bun

Desktop apps launched from macOS Dock, Spotlight, or a Linux desktop launcher often do not inherit shell modifications from `~/.zshrc` or `~/.bashrc`.

- **Go and Rust:** Click **Detect again** in the Console, or open **Settings → Languages** and click **Choose binary…** to point directly to `go` or `rustc` (for example `~/.cargo/bin/rustc` or `/usr/local/go/bin/go`).
- **Go / Rust debuggers:** Confirm `dlv version` (Go) or `xcrun --find lldb-dap` / `lldb-dap --version` (Rust) succeeds in a terminal. Debuggers and language servers read from `PATH`.
- **Node.js, Deno, Bun, system Ruby:** Ensure the binary is on the GUI `PATH`, then click **Retry detection** — no app restart needed.

## The app crashed or will not render properly (Safe Mode & Recovery)

Lingua includes built-in error boundaries, **Safe Mode**, and scoped resets that keep your license intact.

- **Automatic recovery:** If a desktop renderer crashes or runs out of memory, Lingua reloads automatically with a recovery banner and preserves unsaved edits for file-backed tabs.
- **Launch Safe Mode:** Open **Settings → Recovery → Reload in safe mode** (or append `?safe-mode=1` on Web). Safe Mode skips tab restoration, last-project re-open, and plugin discovery without deleting your settings, snippets, or license.
- **Scoped resets (Settings → Recovery):** Reset editor settings, snippets, environment variables, session state, or **Reset everything (keep license)** individually.
- **Manual recovery folder (Desktop):** If corrupted JSON prevents startup entirely, delete the offending file in your OS config folder:
  - **macOS:** `~/Library/Application Support/Lingua/`
  - **Windows:** `%APPDATA%\Lingua\`
  - **Linux:** `~/.config/Lingua/`

## File-changed conflict dialog when saving

Before saving a file-backed tab, Lingua writes atomically and compares the file's SHA-256 hash on disk against what you opened. If another tool (such as Git or a formatter) modified the file externally, Lingua pauses and lets you **Overwrite**, **Reload from disk**, or **Compare** instead of silently clobbering changes.

## License token rejected or device limit reached

- **Check the token:** Make sure you copied the full token string with no extra line breaks or quotes, and apply it under **Settings → Account → License → Paste a license token**.
- **Device limit (3 machines on Pro):** Deactivate an old machine under **Settings → Account → License** to free a slot immediately.
- **Recover a lost token:** Use the recovery flow in **Settings → Account → License** with the email used at checkout, or email `hello@linguacode.dev`.

## Linux file watcher stops updating on large repositories

Linux uses `inotify`, which has a per-user watch limit. Large `node_modules` or build folders can exhaust that limit and trigger a watcher notice. Raise your system limit:

```sh
sudo sysctl fs.inotify.max_user_watches=524288
```

Or click **Refresh** in the Explorer header to resync manually.

## Local AI (Ollama / LM Studio) does not answer in the browser

- **Ollama:** Allow the web origin by setting `OLLAMA_ORIGINS="https://app.linguacode.dev"` before starting Ollama (Desktop connects directly to `localhost` without CORS issues).
- **LM Studio:** Turn on **Enable CORS** in LM Studio's Local Server settings.
- **Safari on Web:** Safari blocks `https://` pages from calling `http://localhost`; use the desktop app or a Chromium/Firefox browser for local AI.

## Reporting a bug safely

If you hit an error boundary, click **Copy redacted error report** and paste it into a [GitHub Issue](https://github.com/johnny4young/lingua/issues). The report strips absolute paths, user code, and secrets automatically.
