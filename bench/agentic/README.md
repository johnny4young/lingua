# Agentic benchmark

Measures whether the Lingua CLI and its `lingua-verify` skill help headless coding
agents fix real bugs. Each case is a small project with one seeded bug, a prompt
that describes the symptom the way a user would, a hidden verifier and a
reference solution.

## Conditions

| Condition | What the agent gets |
| --- | --- |
| `shell` | The case and the host toolchains. A `lingua` stub that exits 127 shadows any installed CLI. |
| `lingua` | The same, plus `lingua` on `PATH` pointing at this checkout's `dist/cli/lingua.cjs`, and the skill: `--plugin-dir skills` for Claude Code, `.agents/skills/lingua-verify` in the work tree for Codex and `agy`, or `--skill-file` for `openai-compat`. For cases with `"workbench": true`, the runner also starts the real Local MCP server with a per-run `0600` session file wired through `lingua mcp`. |

The prompt is identical in both conditions. The benchmark measures whether the
agent chooses Lingua, not whether it can be told to.

## Running

```bash
pnpm run build:cli
pnpm run bench:agentic check                     # every case fails unfixed and passes fixed
pnpm run bench:agentic run --dry-run             # print the run matrix
pnpm run bench:agentic run --agent claude --suite debug --reps 3
pnpm run bench:agentic report output/bench/<run>.jsonl
```

Suites:
- `debug`: seeded CLI/runtime bugs across JS, TS, Python, and Go.
- `mcp`: cases whose failing input or paused debugger frame lives in the workbench (`workbench.json`), exposed via the real Local MCP server in the `lingua` condition. The `shell` condition gets the same evidence as plain files from `evidence/`, so both conditions can pass; prompts may not name either channel (`check` rejects them).
- `workflow`: end-to-end tasks where both conditions start with the same project files, exercising real CLI contracts (`wf-capsule-regression`, `wf-project-contracts`, `wf-http-contract-fix`) and recorded MCP `timeline` debugging (`wf-timeline-bug`).
- `control`: self-contained negative-control case runnable directly with host tools.

Filters: `--agent claude,codex,agy` or `--agent openai-compat` (defaults to `claude,codex`), `--condition shell,lingua`, `--suite <name>`,
`--case <id,id>`, `--reps <n>`, `--model <id>`, `--base-url <url>` (default `http://127.0.0.1:11434/v1` for `openai-compat`),
`--api-key-env <name>` (default `OPENAI_API_KEY`), `--timeout-min <n>` (default 15).
`--keep` leaves the work trees under `~/.cache/lingua-bench/<run>` for inspection.

Open-weight example (Ollama or any OpenAI-compatible server):

```bash
pnpm run bench:agentic run --agent openai-compat --model qwen3-coder:30b --base-url http://127.0.0.1:11434/v1 --suite mcp --reps 3
```

Each run copies the case into a fresh git repository outside this checkout, so
the agent never sees Lingua's own `CLAUDE.md` or `AGENTS.md`, the verifier or
the solution. Results go to `output/bench/<run>.jsonl`, one line per run.

## Permissions

- Claude Code: `claude -p` with `--allowedTools Bash,Read,Edit,Write,Glob,Grep`,
  `--setting-sources project` and `--strict-mcp-config`, so user hooks, plugins
  and MCP servers stay out. With `ANTHROPIC_API_KEY` set it also passes `--bare`,
  which skips the user's `CLAUDE.md`; without it, the user-level `CLAUDE.md` still
  loads in both conditions.
- Codex: `codex exec --sandbox workspace-write`. User-configured Codex MCP
  servers (read from `config.toml` with a TOML parser) are disabled via
  `-c mcp_servers.<name>.enabled=false`, and the bench bridge runs as
  `lingua_bench` so a user's own `lingua` entry never merges into it, while other
  `config.toml` settings (instructions file, memories) apply to both conditions.
  The skill is a repo-scoped copy in the work tree, so Codex can also read it as
  a plain file; that reading shows up as extra input tokens in the `lingua`
  condition.
- agy: `agy -p --dangerously-skip-permissions --sandbox --no-server` with
  `HOME` set to a scratch directory inside the run, so the user's agy config,
  MCP servers (memory servers included), conversations and schema cache stay
  out of every run. Only `~/Library/Keychains` is linked into that home,
  because macOS finds the login keychain through `HOME` and agy keeps its
  sign-in there. The bench server is a work-tree plugin
  (`.agents/plugins/lingua-bench`, server `lingua_bench`).
- openai-compat: file tools resolve symlinks and refuse any path outside the
  work tree or that is not a regular file. `run_command` runs under macOS
  `sandbox-exec` in its own process group, killed when the shell exits: writes
  go only to the work tree, temp directories and the Go cache, files under the
  user's home are unreadable outside the work tree, `PATH` and the `lingua`
  bundle, network is limited to localhost, and the environment is reduced to
  `PATH`, locale, `TMPDIR` and Go settings with a scratch `HOME`. On other
  platforms it returns an error instead of running. `--model` goes to every
  agent, so openai-compat runs on its own.

Apart from that skill read, these leftovers affect both conditions equally, so
they add noise, not bias.

## Metrics

| Field | Meaning |
| --- | --- |
| `success` | The hidden verifier exits 0 after the agent finishes. |
| `toolCalls` | Claude tool uses; Codex command executions and file changes. |
| `inputTokens` / `outputTokens` | Claude: input includes cache reads and writes. Codex: summed per turn. |
| `linguaCalls` | Shell commands that invoke `lingua`, plus `lingua` MCP tool calls. |
| `mcpCalls` | Tool calls routed through the `lingua` MCP server. |
| `durationMs` | Wall time of the agent process. |

Agent runs are noisy: compare medians over at least three repetitions.

## Adding a case

```
cases/<id>/
  case.json       { id, suite, language, prompt, verify: [command, ...args], workbench?: true, ephemeralPort?: true }
  workbench.json  optional fixture for workbench: true ({ tabs, tabDetails, testsSummary?, tests? })
  evidence/       workbench: true only; the same evidence as files, staged for the shell condition
  project/        what the agent sees; with ephemeralPort: true, every __BENCH_PORT__ is replaced by a free loopback port per run
  solution/       files that fix the bug, copied over project/
  verify/         hidden checks, copied into the tree after the agent exits
```

`check` must pass before a case is used: the verifier fails on `project/` and
passes on `project/` plus `solution/` (with `evidence/` staged in both).
