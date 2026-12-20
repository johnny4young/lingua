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
- Codex: `codex exec --sandbox workspace-write --ephemeral --ignore-rules` with an
  isolated per-run `CODEX_HOME` and `ZDOTDIR`. `CODEX_HOME/config.toml` copies
  only `model`, `model_reasoning_effort` and `model_provider` from the user's
  config, plus the non-secret keys of its `[model_providers.<id>]` table (`name`,
  `base_url`, `env_key`, `env_key_instructions`, `wire_api`,
  `requires_openai_auth`, `query_params`, `env_http_headers` and numeric retry or
  timeout keys). Inline secrets such as `experimental_bearer_token` and
  `http_headers` are dropped with a warning that names the key; move them to
  `env_key` or `env_http_headers`. The copy excludes user MCP
  servers, memories, `CODEX_HOME` skills, `AGENTS.md`, hooks, plugins, rules
  and `model_instructions_file`. `HOME` is not isolated, so skills under
  `~/.agents/skills` still reach the prompt by name. `CODEX_HOME/auth.json` is
  symlinked to the user's file when it exists and checked after each run, so an
  atomic token refresh cannot silently replace the symlink; a replaced link
  fails the run, keeps its directory and prints the `cp` command that restores
  the token. Without that file, `CODEX_API_KEY` must be set (`codex exec`
  ignores `OPENAI_API_KEY`), unless `model_provider` is a built-in local
  provider or a custom one without `requires_openai_auth = true`. `ZDOTDIR` writes `.zshenv` and `.zprofile` to
  prepend the run's shim directory even after `/etc/zprofile` (`path_helper`)
  in login `zsh -lc` shells (non-zsh login shells warn and rely on the
  contamination check). The bench bridge runs as `lingua_bench`. The skill
  is a repo-scoped copy in the work tree, so Codex can also read it as a plain
  file; that reading shows up as extra input tokens in the `lingua` condition.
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

For Claude runs without `ANTHROPIC_API_KEY`, the user's `CLAUDE.md` still loads
in both conditions (adding noise across agents, not between conditions). Every
finished run is scanned by `detectContamination` for external `lingua` binaries
or reads under `~/.codex`, `~/.claude`, `~/.gemini` or `~/.agents`; flagged rows are marked
`contaminated: true` and excluded from `report`.

## Metrics

| Field | Meaning |
| --- | --- |
| `success` | The hidden verifier exits 0 after the agent finishes. |
| `toolCalls` | Claude tool uses; Codex command executions and file changes. |
| `inputTokens` / `outputTokens` | Claude: input includes cache reads and writes. Codex: summed per turn. |
| `linguaCalls` | Shell commands that invoke `lingua`, plus `lingua` MCP tool calls. |
| `mcpCalls` | Tool calls routed through the `lingua` MCP server. |
| `durationMs` | Wall time of the agent process. |
| `isolation` | Isolation contract version (`1` for isolated Codex + contamination checks). `report` warns when mixing versions for the same agent. |
| `reasoningEffort` | Configured reasoning effort copied from Codex's allowlisted `config.toml`, when present. |
| `contaminated` | `true` if event logs show a `lingua` binary resolved outside the run's shim dir or reads under the agent's real home config dir; excluded from `report`. |
| `homeCourt` | Optional boolean copied from `case.json` for Lingua-unique contract cases; legacy records without it fall back to `case.json`. |

- `lingua-forced` (diagnostic only, opt-in via `--condition shell,lingua,lingua-forced`): same setup as `lingua` plus a prompt sentence asking the agent to inspect runtime behavior with Lingua first. Never used as adoption proof or published standalone.
- `qualify`: `node scripts/bench-agentic.mjs qualify output/bench/<run>.jsonl` inspects non-`homeCourt` `shell` runs (excluding contaminated, `agentError`, and `timedOut` rows) and exits `0` only when every case has at least 2 agents with `>= 3` clean runs each scoring success rate `<= 2/3` or median tool calls `>= 8`. Cases with no clean runs fail as `NO_CLEAN_RUNS`; fewer than 2 agents fail as `NEEDS_AGENTS`; fewer than 2 agents with 3 clean runs fail as `INSUFFICIENT_DATA`.
- `homeCourt`: optional boolean in `case.json` for cases whose contract/format is unique to Lingua (for example `wf-project-contracts`). `report` prints them in a separate table and `qualify` excludes them so they serve as contract regressions rather than product-value claims.

Agent runs are noisy: compare medians (and min–max ranges printed for `input tokens` and `seconds`) over at least three repetitions.

## Adding a case

```
cases/<id>/
  case.json       { id, suite, language, prompt, verify: [command, ...args], workbench?: true, ephemeralPort?: true, homeCourt?: true }
  workbench.json  optional fixture for workbench: true ({ tabs, tabDetails, testsSummary?, tests? })
  evidence/       workbench: true only; the same evidence as files, staged for the shell condition
  project/        what the agent sees; with ephemeralPort: true, every __BENCH_PORT__ is replaced by a free loopback port per run
  solution/       files that fix the bug, copied over project/
  verify/         hidden checks, copied into the tree after the agent exits
```

`check` must pass before a case is used: the verifier fails on `project/` and
passes on `project/` plus `solution/` (with `evidence/` staged in both).
