# AGENTS.md

Guidance for any agent working in this repository. `CLAUDE.md` is a symlink to
this file; edit this one. Only rules that the code does not show live here.

## Read the doc for the area you touch

Read the matching section before a non-trivial change. The long ones are
indexed by heading, so search them instead of reading them whole.

| Area                                                                              | Doc                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Main, preload, IPC, Vite config, workers, local toolchains, watch state           | `docs/ARCHITECTURE.md`                                                   |
| Renderer and shared TypeScript/React                                              | `src/renderer/README.md`                                                 |
| Which execution class (WASM, interpreter, WebContainer, native) owns a capability | `docs/CAPABILITY_MATRIX.md`; its promotion rules decide any move to WASM |
| Local commands, dev launchers, Pro mode, smokes                                   | `docs/DEVELOPMENT.md`                                                    |
| Cutting a release                                                                 | `docs/RELEASING.md` step by step; `RELEASE.md` is its acceptance gate    |

If a change touches shortcuts, execution behavior or workflow behavior, update
the related docs in the same change.

## Landmines

- Plugin support covers only the built-in language set. Do not describe it as a
  finished user-facing extension system.
- Keep ticket IDs and private planning labels out of source, tests, commit
  messages and public docs. Describe the behavior or invariant instead.
- **A new env consumer has to reach every Vite config that ships it.** This
  covers `import.meta.env.VITE_*` in the renderer or web build and
  `process.env.LINGUA_*` in a main `define`.
  - `vite.web.config.mts` and `vite.renderer.config.mts` need
    `envDir: __dirname`, or repo-root `.env` files never reach their bundles.
  - `vite.main.config.mts` reads env at config-load time, before Vite loads
    `.env` files, so new main defines go through `resolveBuildTimeEnvVar`
    (`build/resolveEnv.mts`).
  - `tests/build/envDefineWiring.test.ts` checks this wiring. It cannot see
    packaging, and `dev:desktop:pro` and `dev:desktop:prod` hide a gap because
    they inject the variable themselves. Check with a packaged
    `pnpm run make:desktop` build: a missed config once made the packaged app
    reject every license with `no-public-key`.
- **Dependency pins live in `pnpm-workspace.yaml`.** The `pnpm.overrides` block
  in `package.json` is a mirror asserted by `tests/build/depFreshness.test.ts`;
  editing it alone does nothing. Keep both in sync. When auditing, compare each
  pin with the current advisory range, because an exact pin can freeze a package
  on a version that a later advisory covers.
- **A root override does not reach `website/`, `license-server/` or
  `update-server/`.** Each has its own lockfile. When patching an advisory,
  search every lockfile for the package and regenerate each affected one with
  its own package manager:
  - `website/` is npm: `npx -y npm@11 --prefix website install --package-lock-only`.
    npm 10 drops the `libc` selectors on native optional packages.
  - The Workers are pnpm: `pnpm --dir <sub> install --lockfile-only`.
  - CI audits all three in one step and fails only at the end, so read the whole
    step log.
- **`pnpm audit --prod` cannot see what Vite bundles.** A devDependency imported
  by main or preload is inlined into `.vite/build/main.js` and ships to users.
  `pnpm run check:bundled-audit` covers that case; see
  `docs/RELEASE_SECURITY.md` § Bundled dependency audit gate.
- **Check the license before bringing in third-party code.** Never copy code
  from GPL or AGPL projects; read them for ideas only. A new runtime dependency
  must pass `pnpm run check:licenses`, and its notice belongs in
  `THIRD_PARTY_NOTICES.md`. If GPUI (Apache-2.0) is ever adopted, never depend
  on or copy Zed's GPL-3.0 crates `ui`, `theme`, `editor`, `component`,
  `terminal` or `terminal_view`.

## Verify user-facing changes in a running app

A change to a component, Settings section, status notice, shortcut or i18n
string is done only after you have seen it work in a running app. Unit tests
miss runtime render errors, Tailwind class collisions, store rehydration timing
and i18n interpolation bugs.

Use the cheapest target that can show the change:

1. **Web build**, the default for renderer work: `pnpm run build:web`, then
   `pnpm run preview:web` (port 4173), driven with Playwright. Prefer DOM
   snapshots to screenshots: they cost fewer tokens and can be queried.
2. **Electron**, when web cannot exercise the behavior (main-process IPC with no
   web stub, crash reporter, protocols). Drive it with the Electron Stagewright
   MCP. `pnpm run smoke:desktop:stagewright` is the light launch check;
   `pnpm run smoke:desktop` runs the full native runtime matrix.
3. **Computer use**, only for a flow that cannot be scripted.

An isolated component or static HTML file can use an embedded preview instead.

In each pass:

- Exercise the happy path and the primary error path.
- If copy changed, set `lingua-settings.language` to `es`, reload, and check
  that the changed strings render with no missing keys.
- End with zero console errors, then stop the preview server.

You can skip this when nothing user-facing changes and the diff is only docs,
tests, shared helpers with component-test coverage, or dependency updates with
no behavior change. If the preferred tool is unavailable, an equivalent harness
with the same assertions is fine; static tests are not. Report which harness ran
and anything you could not validate.

## Workflow

- While iterating, run the tests for what you changed. Before a change is done,
  run `pnpm test -- --run` and `pnpm run preflight` once. Preflight runs the
  static CI gates; add `--full` when the web bundle budget can move. The
  pre-push hook runs the default set again. Keep `scripts/preflight.mjs` in
  strict parity with `.github/workflows/ci.yml` (`tests/scripts/preflight.test.ts`).
  In fresh worktrees, install `website/`, `license-server/` and `update-server/`
  before running `pnpm run check:deadcode` or verifying zero `skipped` preflight
  gates.
- Every `feat`, `fix`, `perf` or breaking commit needs a CHANGELOG.md entry for
  the next version or a `Changelog: none` body line. Commits that touch only
  `.github/`, `.githooks/`, `docs/`, `tests/` or root Markdown are exempt. Note
  that `pnpm run changelog:check` validates dated release headings, not
  `## [Unreleased]`, so non-exempt commits on feature/fix branches still need
  `Changelog: none` even when you add an `Unreleased` bullet.
- Do not insert `--` between `pnpm run test:e2e:web` and Playwright flags
  (`--workers`, `--repeat-each`); `scripts/run-playwright-web-validation.mjs`
  forwards literal `--` to Playwright, turning later flags into file filters.
- `pnpm test` does not type-check, and the root `tsconfig.json` covers only
  `src/**`. A `// @ts-expect-error` in a test therefore guards nothing unless
  `tsconfig.test.json` includes the file and `pnpm run typecheck:tests` runs.
  When a test exists to make a compile-time assertion, include it there and
  break the type once to see the gate fail. Widen that config one directory per
  change and fix the errors rather than silencing them; its header has the
  current list and rules.
- **Probes share five macOS runners with every repository on the account.** A
  temporary or diagnostic workflow, or a dispatch used as one, always sets
  `timeout-minutes`; one that fans out (a matrix, repeated runs) also sets
  `strategy.max-parallel: 2`. Run it between 07:00 and 11:00 UTC when it can
  wait. Release and full-suite runs are not probes.
- Keep scope tight. Report out-of-scope findings instead of expanding the change.

## Testing Pro locally

There is no switch that turns on Pro: the app trusts only a signed license
token. `pnpm run dev:web:pro` and `pnpm run dev:desktop:pro` start the app with
a throwaway key and print a token to paste into Settings. Options, reverting and
minting a token as data are in `docs/DEVELOPMENT.md` § Testing Pro locally.
Never commit `dev-license.json`.

## Spanish copy

Spanish strings, in `src/renderer/i18n/locales/es/` and anywhere else we ship
them, use neutral Latin American Spanish with **tuteo**, never rioplatense
voseo, so the product reads naturally across regions.

- Imperative: `Pega`, `Copia`, `Elige`, `Prueba`, `Activa`; not `Pegá`, `Copiá`,
  `Elegí`, `Probá`, `Activá`.
- Present: `necesitas`, `quieres`, `puedes`; not `necesitás`, `querés`, `podés`.

## Commits and pull requests

- Conventional Commits with a scope, such as `feat(settings): …` or
  `fix(main): …`. Use hyphen bullets in the body.
- No double quotes or backticks in commit messages: they break the heredoc the
  maintainer commits with.
- Never add AI co-authorship trailers, generated-by lines or signatures to
  commits or PRs, unless the user asks for it in the same turn.
