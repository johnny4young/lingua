---
title: Notebooks, debugging, and projects
description: Combine JS, TS, Python, and SQL cells in notebooks, step through code with breakpoints or Execution Timeline, and work on local projects.
order: 5
section: workspaces
keywords: [notebook, linguanb, ipynb, debugger, breakpoints, delve, lldb-dap, timeline, run regions, terminal, tests, projects, lingua sync]
---

Beyond single-file scratchpads, Lingua supports multi-language notebooks, interactive debugging, step-by-step execution replay, and folder-based project workflows.

## Multi-language notebooks (Pro)

Open a notebook with `Cmd/Ctrl+Alt+N` or drop an existing `.linguanb` or Jupyter `.ipynb` file onto the window.

- **Mixed cells:** Combine **JavaScript**, **TypeScript**, **Python**, **SQL** (`Local · DuckDB`), and **Markdown** cells in one document.
- **Inline answers and charts:** Code cells display answers beside each line; SQL cells display results and an inline **Chart** toggle.
- **Cross-cell SQL variables:** Bind a SQL cell with `as <variable>` to pass up to 1,000 query rows directly into downstream JavaScript, TypeScript, or Python cells, with clickable **Available:** starter chips.
- **Stale cell tracking:** Editing an executed cell marks downstream cells stale across languages without auto-running them. Click **Refresh** in the toolbar to restart kernels and replay the stale chain cleanly.
- **Controls:** Active-cell actions (**Run cell**, **Run above**, **Run from here**) live in the command bar; document actions (**Run all**, **Restart kernel**, **Clear outputs**, **Export**) live in the notebook toolbar.

## Interactive debugger

Click the editor gutter beside a line number (or press `Cmd/Ctrl+Shift+B`) to toggle a breakpoint.

- **Supported languages:** JavaScript, TypeScript, Python, Go (requires `dlv`), and Rust (requires `lldb-dap`).
- **Conditional breakpoints and logpoints:** In JavaScript and TypeScript, `Alt/Option+click` a gutter mark to cycle between breakpoint, conditional breakpoint, and logpoint.
- **Zero-breakpoint start:** Starting **Debug** with no breakpoints pauses automatically on the first executable statement across all five languages.
- **Stepping shortcuts:** `F5` Continue, `F10` Step over, `F11` Step into, `Shift+F11` Step out.
- **Inline inspection:** While paused, variables and changed values appear directly beside the lines that use them, while the **Debugger** dock tab shows **Locals**, **Watch**, **Call stack**, and **Breakpoints** side by side.

## Execution Timeline and Run Regions

- **Execution Timeline:** Choose **Record run** in the Run menu (JS/TS Worker and Python) to scrub forward and backward through every executed statement in the **Timeline** tab (`←`/`→` step, `Shift+←`/`→` step over) without re-running your code. Free keeps the last 20 steps; Pro keeps up to 5,000 steps.
- **Run Regions:** Split a JS/TS file with `// %% region-name` or Python with `# %% region-name`. Pressing `Cmd/Ctrl+Enter` runs up to the region at the cursor; `Cmd/Ctrl+Shift+Enter` runs the whole file.

## Local projects, tests, and terminal

Open a folder from the Explorer (`Cmd/Ctrl+B`) or Quick Open (`Cmd/Ctrl+P`). Files opened from a project start in manual **Run** mode so modules never execute unexpectedly on open.

- **Project search and replace:** `Cmd/Ctrl+Shift+F` searches with ripgrep respecting `.gitignore` (toggle **Include Git-ignored files** in Settings → Editor). `Cmd/Ctrl+Shift+H` previews and applies literal or regex replacements with hash verification to avoid overwriting externally modified files.
- **Project test runner (Desktop):** Open the **Tests** dock tab to auto-detect Vitest, Jest, Pytest, Go, or Cargo. Passing and failing assertions render inline in the editor's answer column, and clicking a failing JS/TS test highlights relevant uncommitted Git changes.
- **Integrated project terminal (Desktop):** Open **Terminal** in the dock and click **Start terminal** to launch your default shell in the project root. Sessions stay alive across dock tab switches, support clickable `Cmd/Ctrl+click` URLs and OSC 8 hyperlinks, and render with WebGL2 acceleration (automatic DOM fallback).
- **Git-friendly `.lingua/` sync:** Export and import shared SQL queries (`.lingua/sql/*.sql`) and HTTP requests (`.lingua/http/*.json`) with secrets automatically stripped before writing to disk.

> **Trust boundary:** Project tests and the integrated terminal execute with your OS user permissions — they are not sandboxed. Only run tests or shell commands inside projects you trust.
