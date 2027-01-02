# Contributing

Thanks for helping improve Lingua. This repository is published under
**FSL-1.1-MIT** (see [`LICENSE`](./LICENSE); Functional Source License, Version
1.1, converting to MIT two years after each release). By submitting a
contribution, you grant the project maintainer a perpetual, irrevocable,
worldwide, non-exclusive, royalty-free, sublicensable copyright and patent
license to use, modify, redistribute, and relicense your contribution as part of
Lingua (including under FSL-1.1-MIT, MIT upon conversion, and commercial
offerings).

Participation is governed by our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Prerequisites & Setup

- **Node.js 26** (pinned in `.nvmrc`, `>=26.13.1`)
- **pnpm 11** (`corepack enable` reads `packageManager` from `package.json`)

```bash
pnpm install
pnpm run dev:web
```

Desktop development uses:

```bash
pnpm run dev:desktop
```

To test Pro-gated surfaces locally with a throwaway signed license token, run
`pnpm run dev:web:pro` or `pnpm run dev:desktop:pro` (never commit
`dev-license.json`). Use `.env.example` as the reference for local env
overrides, and never commit private keys, API tokens, signing certificates,
webhook secrets, or real license tokens.

### Multi-package layout

- Root app & CLI: `pnpm` (`pnpm-lock.yaml`, `pnpm-workspace.yaml`)
- Marketing site (`website/`): standalone `npm` package — see [`website/CONTRIBUTING.md`](./website/CONTRIBUTING.md)
- Cloudflare Workers (`license-server/`, `update-server/`): independent `pnpm` lockfiles

## Architecture & Development Guides

- [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md) — full command reference, Pro testing, smokes, and packaging
- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — Electron main/preload, IPC, workers, and watch state
- [`src/renderer/README.md`](./src/renderer/README.md) — renderer layout, Zustand stores, and styling rules
- [`AGENTS.md`](./AGENTS.md) — repository guardrails and landmines

## Expected Checks

Before proposing a non-trivial change, run the relevant local checks:

```bash
pnpm test -- --run
pnpm run preflight -- --full
pnpm run format:check
```

`preflight` runs the static CI gates (changelog, type checks including
`typecheck:tests`, Oxlint, i18n parity and copy guard, licenses, and dead code)
and, with `--full`, the web build and performance budget. The pre-push hook
installed by `pnpm install` runs it without `--full`.

A `feat`, `fix`, or `perf` commit that changes shipped code needs a
`CHANGELOG.md` entry for the next version or a `Changelog: none` line in its
body. Commits that touch only `.github/`, `.githooks/`, `docs/`, `tests/`, or
root Markdown are exempt.

When changing user-facing copy, update both English and neutral Latin American
Spanish (`tuteo`, never rioplatense `voseo`) catalogs under
`src/renderer/i18n/locales/` and verify with `pnpm run check:i18n`.

Renderer-facing changes also need a running-app smoke pass. The default path is
the web preview (`pnpm run build:web` + `pnpm run preview:web`) with zero
browser console errors. Desktop-only IPC, native execution, updater, or packaged
behavior should use the desktop smoke paths documented in
[`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md) and [`RELEASE.md`](./RELEASE.md).

## Documentation

- Public setup, licensing, privacy, security, and release docs should stay in
  root-level or `docs/` Markdown files.
- Do not add machine-local absolute links.
- Do not describe plugin support as a finished third-party extension ecosystem
  until the UI and runtime model support that claim.

## Commit Hygiene

Use Conventional Commits with a scope (for example `fix(sql): ...` or
`docs(readme): ...`) and avoid double quotes or backticks in commit messages. Do
not add AI co-authorship trailers, generated-by watermarks, private local paths,
or tool-specific signatures to commits or PR descriptions.
