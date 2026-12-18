---
title: Keyboard shortcuts
description: Default keyboard shortcuts for running code, navigating workspaces, debugging, SQL queries, Vim mode, and the Global Quick Launcher.
order: 11
section: reference
keywords: [shortcuts, keybindings, hotkeys, vim, command palette, quick launcher, debugger, sql, http, rebind]
---

Open the interactive **Keyboard Shortcuts** overlay anytime from the Command Palette (`Cmd/Ctrl+Shift+P` → `Open keyboard shortcuts`) or **Settings → Shortcuts** to search bindings, rebind keys inline, switch presets, or export and import JSON override bundles.

## Execution and files

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Run or stop active file / statement / request | `Cmd+Enter` | `Ctrl+Enter` |
| Run whole file (when using `%%` regions) | `Cmd+Shift+Enter` | `Ctrl+Shift+Enter` |
| Stop an active run or SQL query | `Cmd+.` | `Ctrl+.` |
| Save active tab / save SQL scratch | `Cmd+S` | `Ctrl+S` |
| Save as | `Cmd+Shift+S` | `Ctrl+Shift+S` |
| Open file | `Cmd+O` | `Ctrl+O` |
| Close active tab | `Cmd+W` | `Ctrl+W` |

## Navigation and overlays

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Quick Open (files, or SQL tables on SQL tab) | `Cmd+P` | `Ctrl+P` |
| Command Palette | `Cmd+Shift+P` | `Ctrl+Shift+P` |
| Recent commands | `Cmd+;` | `Ctrl+;` |
| Toggle Explorer / Tool list / SQL Explorer | `Cmd+B` | `Ctrl+B` |
| Show or hide results dock | `Cmd+\` | `Ctrl+\` |
| Search in project files | `Cmd+Shift+F` | `Ctrl+Shift+F` |
| Replace in project files | `Cmd+Shift+H` | `Ctrl+Shift+H` |
| Go to symbol in file (JS/TS) | `Cmd+Shift+O` | `Ctrl+Shift+O` |
| Settings (or focus filter inside Settings) | `Cmd+,` | `Ctrl+,` |
| Jump to explained error line | `Cmd+J` | `Ctrl+J` |
| Close open overlay | `Escape` | `Escape` |

> **Settings tabs:** While Settings is open, press `Cmd/Ctrl+1` through `0` to jump directly across General (`1`), Appearance (`2`), Editor (`3`), Languages (`4`), Environment (`5`), Privacy (`6`), Account (`7`), Integrations (`8`), Shortcuts (`9`), and Recovery (`0`).

## Workspaces and panels

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Developer Utilities (focuses search) | `Cmd+K` | `Ctrl+K` |
| Utility Pipelines | `Cmd+Shift+G` | `Ctrl+Shift+G` |
| HTTP workspace | `Cmd+Shift+K` | `Ctrl+Shift+K` |
| SQL workspace | `Cmd+Option+S` | `Ctrl+Alt+S` |
| New Notebook (Pro) | `Cmd+Option+N` | `Ctrl+Alt+N` |
| Run Capsules browser | `Cmd+Option+C` | `Ctrl+Alt+C` |
| Recent runs | `Cmd+Option+H` | `Ctrl+Alt+H` |
| Compare runs (Pro) | `Cmd+Shift+D` | `Ctrl+Shift+D` |
| Presenter mode | `Cmd+Option+P` | `Ctrl+Alt+P` |

## Debugger and Timeline

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Toggle breakpoint | `Cmd+Shift+B` | `Ctrl+Shift+B` |
| Continue | `F5` | `F5` |
| Step over | `F10` | `F10` |
| Step into | `F11` | `F11` |
| Step out | `Shift+F11` | `Shift+F11` |
| Timeline step back / forward | `←` / `→` | `←` / `→` |
| Timeline step over calls | `Shift+←` / `Shift+→` | `Shift+←` / `Shift+→` |

## Global Quick Launcher and Vim mode

- **Global Quick Launcher (Desktop, opt-in):** Turn on under **Settings → Shortcuts** and pick `Cmd/Ctrl+Shift+Space`, `Cmd/Ctrl+Alt+L`, or `Cmd/Ctrl+Shift+L` to focus Lingua and open the Command Palette from any app. On macOS it reopens the window if closed while Lingua is still running.
- **Vim mode (opt-in):** Enable under **Settings → Editor**. Vim keybindings attach automatically across code tabs, reloads, and workspace switches.
- **Project terminal scrollback search:** Press `Cmd+F` (macOS) or `Ctrl+F` (Windows/Linux) inside the integrated terminal to search terminal output with regex, case-sensitivity, and `Enter`/`Shift+Enter` match navigation (`Esc` closes search and restores focus).
- **Project terminal focus escape:** Press `Shift+Esc` inside the integrated terminal to move keyboard focus back to the app shell without stopping the running shell.
