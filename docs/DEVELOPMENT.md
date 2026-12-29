# Development workflow

This file collects the contributor-facing workflow for Lingua: clone, run, test, smoke, build, and ship from a local checkout. The repo's product overview, requirements, and licensing summary live in [`README.md`](../README.md). End-user product reference (keyboard shortcuts, deep links, plugin format) lives in [`USAGE.md`](./USAGE.md).

## Quickstart

```bash
git clone https://github.com/johnny4young/lingua.git
cd lingua
pnpm install
pnpm run dev:desktop
```

For browser-only iteration, use:

```bash
pnpm run dev:web
```

Package manager policy: the app, license server, and update server are pnpm-only
(`package.json`, `license-server/package.json`, and
`update-server/package.json`). Use `corepack enable` if your shell does not
already resolve the pinned `pnpm@11.29.1`; do not commit npm or Yarn lockfiles
for those packages. `website/` remains a standalone npm package with its own
`package-lock.json`; use the commands documented in `website/CONTRIBUTING.md`
there.

The renderer's folder map and state ownership are in
[`src/renderer/README.md`](../src/renderer/README.md).

## Configuration env vars

Renderer + main-process build-time variables Lingua reads. Renderer keys are
substituted into the bundle by Vite at build time; main-process keys are read
by `vite.main.config.mts` through `loadEnv()` at config-load time so packaged
desktop builds see repo-root `.env` / `.env.production` values. See
`vite.web.config.mts`, `vite.renderer.config.mts`, and `vite.main.config.mts`
for the wiring.

| Name                                 | Scope                 | Purpose                                                                                                                                                           |
| ------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_BASE_PATH`                     | web build             | Public base path for the standalone web bundle. Defaults to `/`; Cloudflare Pages deploys `app.linguacode.dev` from `/`.                                          |
| `VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK` | renderer + main build | Ordered Ed25519 verification keyring (one JWK or a JSON array during overlap). Missing or malformed values keep every build on Free / local-verify failure paths. |
| `LINGUA_LICENSE_PUBLIC_KEY_JWK`      | main build            | Main-process alias for the same ordered keyring. `vite.main.config.mts` accepts either this or the `VITE_` form.                                                  |
| `VITE_LINGUA_LICENSE_SERVER_URL`     | renderer + main build | License-server base URL for activation, status, recovery, education, and trial endpoints. Unset keeps web/desktop server sync disabled.                           |
| `LINGUA_LICENSE_SERVER_URL`          | main build + runtime  | Desktop main-process override for the license-server base URL. Dev launchers can set it without rebuilding main.                                                  |
| `VITE_LINGUA_UPDATE_SERVER_URL`      | web renderer build    | Update-server base URL for the web update banner. Defaults to `https://updates.linguacode.dev`.                                                                   |
| `VITE_LINGUA_APP_VERSION`            | renderer build        | App version exposed to telemetry and web update checks. Seeded automatically from `package.json#version`; override only for release tests.                        |
| `LINGUA_WEBSITE_URL`                 | shared build metadata | Optional website URL override for app metadata. Falls back to `package.json#homepage` when present.                                                               |
| `VITE_LINGUA_WEB_RUNTIME_BASE`       | web production build  | Public runtime prefix for oversized DuckDB/Ruby WASM. Defaults to `https://downloads.linguacode.dev/web-runtime`; deploys set it from `R2_PUBLIC_BASE`.           |
| `VITE_LINGUA_TELEMETRY_URL`          | renderer build        | HTTPS endpoint that receives redacted telemetry events when the user has opted in. Unset disables telemetry.                                                      |
| `VITE_LINGUA_TELEMETRY_DISABLED`     | renderer build        | Set to `1` to disable telemetry regardless of user choice.                                                                                                        |
| `LINGUA_CRASH_REPORTER_URL`          | main runtime          | Minidump submission endpoint. Unset disables crash reporting.                                                                                                     |
| `LINGUA_CRASH_REPORTER_DISABLED`     | main runtime          | Set to `1` to disable crash reporting regardless of user choice.                                                                                                  |

Use [`.env.example`](../.env.example) as the safe template for local overrides. Never commit private keys, API tokens, signing certificates, webhook secrets, or real customer license tokens.

## Quality checks

Before pushing, run the two commands the pre-push hook and CI rely on:

```bash
pnpm test -- --run       # unit and component suites
pnpm run preflight       # changelog, types, lint, i18n, licenses, dead code; add --full for web budget and Rust gates
```

The individual gates, for when one of them fails:

```bash
pnpm run lint
pnpm run check:telemetry-call-sites
pnpm run check:i18n
pnpm run check:i18n:copy
pnpm run report:i18n-usage
pnpm run check:deadcode
pnpm run check:deadcode:config
pnpm test
pnpm exec tsc --noEmit
pnpm run check:prod-audit
pnpm run check:bundled-audit
pnpm run check:website-audit
pnpm run build:web
pnpm run smoke:desktop:stagewright
pnpm run smoke:desktop:fs-ipc
pnpm run smoke:desktop
```

These are the main local verification commands. The independent-project CI job runs both dead-code commands after installing the root, website, and Worker lockfiles; the package-boundary probe creates and removes one temporary unused file in each package and fails if Knip misses any of them. `check:prod-audit` is the same blocking production-graph advisory gate CI runs on every PR — run it locally to catch a prod `high`/`critical` dependency before pushing. `check:bundled-audit` covers what that gate structurally cannot: `pnpm audit --prod` reads package.json `dependencies` only, while Vite inlines the main and preload graphs, so a devDependency imported by `src/main/**` (today `undici` and `ws`) ships inside the packaged bundle unseen. CI and release also audit the independently locked `license-server`, `update-server`, and `website` production graphs (the website through `check:website-audit`, which honors the reviewed, expiring exceptions in `scripts/website-audit-exceptions.json`); the root dev-inclusive `pnpm audit` remains advisory. Release runs add exact release-tag changelog validation plus SBOM/license artifact generation.

## Package script reference

`package.json#scripts` is grouped by workflow. Keep
this table in sync when adding or renaming scripts; it is the contributor
reference for what each command owns.

| Script                       | Owns                                                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dev:web`                    | Browser-only Vite dev server on port 5174.                                                                                                                                                                                           |
| `dev:web:pro`                | Browser dev server plus throwaway signed license token for local Pro UI testing.                                                                                                                                                     |
| `dev:desktop`                | Managed Electron desktop launcher with renderer dev server ownership.                                                                                                                                                                |
| `dev:desktop:sync`           | Desktop launcher after rebuilding/resyncing main and preload artifacts.                                                                                                                                                              |
| `dev:desktop:pro`            | Desktop launcher plus throwaway signed license token for local Pro UI testing.                                                                                                                                                       |
| `dev:desktop:prod`           | Production-mode desktop dev launcher for packaged-env parity checks.                                                                                                                                                                 |
| `dev:desktop:rust`           | Builds the Wry bridge (and desktop renderer if absent) and launches the experimental native Rust desktop shell (`rust/desktop`).                                                                                                     |
| `build:web`                  | Production web bundle under `dist/web`.                                                                                                                                                                                              |
| `build:cli`                  | Rebuilds the distributable `lingua` CLI bundle.                                                                                                                                                                                      |
| `package:cli`                | Builds and validates the public npm tarball; on Linux/Windows x64 it also emits a native Node single-executable archive, with optional post-injection Authenticode signing on Windows.                                                                                       |
| `check:cli-publication`      | Verifies that a stable release's npm tarball matches its checksum, version, public manifest, repository identity, and exact four-file allowlist without authenticating or publishing.                                                                                       |
| `check:cli-publish-prereqs`  | Uses the authenticated GitHub CLI plus the public npm registry to inspect release immutability, the protected environment and reviewer count, bootstrap-secret presence, and package state without reading secret values or changing external configuration.               |
| `check:windows-signing-prereqs` | Uses the authenticated GitHub CLI to inspect only the names of the two repository secrets required by the Authenticode path, while keeping certificate trust and draft-release verification explicit manual gates.                                          |
| `distribution:status`       | Reads public GitHub/npm state and compares it with the generated Homebrew/winget manifests; emits Markdown, JSON, or bilingual standalone HTML without publishing or changing a registry.                                                                                  |
| `preview:web`                | Serves the latest built web bundle locally.                                                                                                                                                                                          |
| `smoke:project-templates`    | Materializes, installs, and executes every curated multi-file project template, then writes a diagnostic JSON artifact.                                                                                                              |
| `smoke:desktop:stagewright`  | Lightweight Electron Stagewright MCP desktop UI launch/snapshot/console-error smoke.                                                                                                                                                 |
| `smoke:desktop:fs-ipc`      | Real main/preload filesystem boundary smoke for malformed payload rejection and valid file/watch recovery; build desktop bundles first.                                                                                                |
| `smoke:desktop`              | Full desktop smoke flow against the dev server.                                                                                                                                                                                      |
| `smoke:desktop:offline`      | Desktop smoke with non-loopback network requests blocked.                                                                                                                                                                            |
| `smoke:desktop:packaged`     | Release-blocking packaged-app smoke against the host-native app under `out-builder`.                                                                                                                                                 |
| `build:runtime-assets`       | Writes the runtime-asset manifest and lock evidence.                                                                                                                                                                                 |
| `check:runtime-assets`       | Verifies the runtime-asset manifest without writing.                                                                                                                                                                                 |
| `sbom:release`               | Generates release compliance artifacts, including SBOM evidence.                                                                                                                                                                     |
| `check:licenses`             | Enforces the third-party license allowlist.                                                                                                                                                                                          |
| `check:rust-licenses`        | Checks every Cargo manifest under `rust/` for `FSL-1.1-MIT` (`license-file`), rejects crates outside the approved license list, and requires a notice for each direct crate.                                                         |
| `check:rust-cli`             | Runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` across `rust/app` and its 11 pure-Rust library crates.                                                                                       |
| `check:rust-desktop`         | Verifies `rust/desktop/src/wry-bridge.js` drift, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test` for `rust/desktop`.                                                                              |
| `bench:desktop:rust`         | Builds the release `rust/desktop` binary and benchmarks cold launch (`--smoke-probe`), peak RSS, and disk footprint vs Electron.                                                                                                     |
| `license:report`             | Regenerates `docs/THIRD_PARTY_LICENSE_REPORT.md`.                                                                                                                                                                                    |
| `compliance:release`         | Regenerates the complete release compliance artifact set.                                                                                                                                                                            |
| `check:release-infra`        | Probes the public R2 web-runtime assets (`R2_PUBLIC_BASE`) for public access + CORS before a release. Desktop release binaries are not stored there.                                                                                 |
| `release:preflight`          | Runs the release-blocking gates locally, CI-faithfully (license rotation with an absent `.env`, R2 readiness, changelog/version, prod audit, licenses, compliance, a fresh production web build before performance, and optional desktop smoke), before dispatching the Release workflow. |
| `check:license-rotation`     | Asserts the embedded verification keyring is registered, ordered, non-drifted, public-only, and that its active key is inside the rotation SLA (`docs/security/license-key-registry.json`).                                          |
| `check:prod-audit`           | Fails closed on a `high`/`critical` advisory in the production dependency graph (`pnpm audit --prod`) or in the pinned pnpm version; runs in PR CI and release.                                                                                                    |
| `check:bundled-audit`        | Fails closed on a `high`/`critical` advisory in a dependency Vite inlines into the packaged main/preload bundle, which `pnpm audit --prod` cannot see; runs in PR CI and release.                              |
| `check:website-audit`        | Fails closed on a `high`/`critical` advisory in `website/package-lock.json`, except reviewed, unexpired entries in `scripts/website-audit-exceptions.json`; runs in PR CI and release.                            |
| `performance:report`         | Collects bundle/runtime performance measurements.                                                                                                                                                                                    |
| `performance:activation`     | Repeats cold web and desktop activation/first-Run samples and writes median/IQR diagnostics plus current eager runner import evidence.                                                                                               |
| `performance:baseline`       | Rewrites the committed performance baseline from current measurements.                                                                                                                                                               |
| `check:performance`          | Compares current measurements against the committed baseline.                                                                                                                                                                        |
| `changelog:draft`            | Drafts changelog entries from conventional commits.                                                                                                                                                                                  |
| `changelog:check`            | Blocks version/changelog drift before release.                                                                                                                                                                                       |
| `preflight`                  | Runs the static CI gates locally (`--full` adds the web build/budget and Rust CLI/desktop gates); the pre-push hook runs it.                                                                                                         |
| `test`                       | Runs the Vitest suite once.                                                                                                                                                                                                          |
| `check:deadcode`             | Complete Knip gate across the root app, standalone website, license Worker, and update Worker (config in `knip.jsonc`): unreferenced files, unused/unlisted dependencies, unresolved imports, dead exports/types, duplicates, unexpected binaries, and configuration hints. Narrow dynamic-runtime and host-command allowlists are documented in place. Stops with the install commands when a sub-project has no `node_modules`. |
| `check:deadcode:config`      | Negative configuration proof: creates one temporary unused source file inside each of the four package boundaries, requires Knip to report all four, and removes every probe in a `finally` block. |
| `typecheck:tests`            | Scoped `tsc -p tsconfig.test.json` pass that type-checks the branded-id swap-attack compile guard under `tests/` (root `tsc --noEmit` covers `src/**` only).                                                                         |
| `test:e2e:web`               | Runs the Playwright web validation wrapper on a port private to the checkout.                                                                                                                                                        |
| `test:visual:web`            | Compares Playwright screenshots of shared surfaces (workspace, palette, Quick Open, stdin panel, Settings) in light and dark against the per-platform baselines in `tests/visual/__screenshots__`. Opt-in, not part of CI.             |
| `test:smoke:web:license`     | Runs the web license smoke test.                                                                                                                                                                                                     |
| `test:watch`                 | Starts Vitest watch mode.                                                                                                                                                                                                            |
| `test:coverage`              | Runs the Vitest suite instrumented with the v8 coverage provider; reports land in `output/coverage/` and the ratcheted thresholds in `vitest.config.mts` fail the run when coverage drops below the last measured floor. |
| `lint`                       | Runs ESLint over the repo, then the telemetry call-site audit.                                                                                                                                                                       |
| `check:telemetry-call-sites` | Enforces the typed React telemetry entry point and ratchets the grandfathered lower-level direct-call baseline downward.                                                                                                             |
| `check:i18n`                 | Validates locale shape and key parity.                                                                                                                                                                                               |
| `check:i18n:copy`            | Flags obvious hardcoded renderer copy in touched files.                                                                                                                                                                              |
| `report:i18n-usage`          | Advisory AST inventory of literal, dynamic-family, and plural key usage. Prints possible unused keys but never deletes them or blocks CI; inspect indirect callers before removing anything. |
| `format`                     | Runs Oxfmt over source, JSON, Markdown, and CSS files.                                                                                                                                                                              |
| `format:check`               | Checks repository formatting with Oxfmt without modifying files.                                                                                                                                                                    |
| `prepare:node-pty`           | Restores executable permissions on node-pty's Unix `spawn-helper`; desktop builds run it automatically before packaging.                                                                                                           |
| `build:desktop-bundles`      | Builds the main/preload/renderer Vite output into `.vite/` for electron-builder to package.                                                                                                                                          |
| `package:desktop`            | Builds an unpacked desktop app (`electron-builder --dir`, ad-hoc signed).                                                                                                                                                            |
| `make:desktop`               | Builds installers for the host platform with electron-builder.                                                                                                                                                                       |
| `make:desktop:mac`           | Builds macOS installers/artifacts (dmg + zip).                                                                                                                                                                                       |
| `make:desktop:linux`         | Builds Linux installers/artifacts (AppImage).                                                                                                                                                                                        |
| `make:desktop:win`           | Builds Windows installers/artifacts (NSIS).                                                                                                                                                                                          |
| `publish:desktop`            | Builds and publishes installers + the auto-update feed to GitHub Releases.                                                                                                                                                           |
| `prepare`                    | Verifies node-pty's Unix helper permissions and rebuilds the CLI bundle after install/pull.                                                                                                                                         |

## i18n contributor workflow

- Locale files live in `src/renderer/i18n/locales/<language>/`. The current source locale is `src/renderer/i18n/locales/en/common.json`.
- English `common.json` ships in the initial bundle and counts toward the web performance budget. Copy that only a lazy surface uses can live in its own file under each locale, merged into the `common` namespace when that surface loads: `sqlConnections.json` is registered by `src/renderer/i18n/sqlConnectionsCatalog.ts` with the SQL workspace, `httpBuilder.json` (HTTP builder, response tree and test copy) by `src/renderer/i18n/httpBuilderCatalog.ts` with the HTTP workspace, `debugger.json` (the Debugger tab and step HUD; the gutter label, the Console paused row and the panel load error stay in `common.json`) by `src/renderer/i18n/debuggerCatalog.ts` with the debugger panel and HUD, `explain.json` (the anchored explain panel and the failing-line actions) by `src/renderer/i18n/explainCatalog.ts` with those surfaces, `tests.json` by `src/renderer/i18n/testsCatalog.ts` with the Tests tab, `runCompare.json` by `src/renderer/i18n/runCompareCatalog.ts` with Compare runs, `timeline.json` by `src/renderer/i18n/timelineCatalog.ts` with the Timeline tab, `runRegions.json` by `src/renderer/i18n/runRegionsCatalog.ts` with the Run regions bar, `sqlInstant.json` by `src/renderer/i18n/sqlInstantCatalog.ts` with Instant SQL, `pipelineJs.json` by `src/renderer/i18n/pipelineJsCatalog.ts` with the pipeline panel, `clipboardChains.json` by `src/renderer/i18n/clipboardChainsCatalog.ts` with the clipboard-aware utilities and Settings › Utilities, `localMcp.json` by `src/renderer/i18n/localMcpCatalog.ts` with Settings › Local MCP, `sqlLocalEngine.json` by `src/renderer/i18n/sqlLocalEngineCatalog.ts` with the native SQL engine settings and runtime, `settingsPrivacy.json` by `src/renderer/i18n/settingsPrivacyCatalog.ts` with Settings › Privacy; all load with the lazy Spanish catalog. Every file needs the same keys in each locale (`pnpm run check:i18n`).
- Add new user-facing copy with stable semantic keys such as `settings.title`; do not use raw English sentences as keys.
- Resolve translated text at render/use sites with `t(...)` or shared i18n helpers instead of storing translated labels in config/state objects.
- Keep these values non-localized in the current MVP: code samples, generated file names, language ids, plugin ids, and similar internal identifiers.
- Command palette discoverability stays language-aware: localize labels/descriptions, but keep English aliases in keyword lists when they help search.
- Spanish copy uses **neutral Latin American Spanish — tuteo** (`Pega`, `Copia`, `necesitas`, `puedes`), never rioplatense voseo (`Pegá`, `Copiá`, `necesitás`, `podés`). See [`AGENTS.md`](../AGENTS.md) for the full register guide.

Verification commands:

```bash
pnpm run check:i18n
pnpm run check:i18n:copy
```

What they enforce:

- `check:i18n` fails on invalid locale JSON, missing translation keys, and orphaned keys relative to the English source locale.
- `check:i18n:copy` inspects touched `src/renderer/**/*.ts(x)` files and flags obvious hardcoded JSX copy or literal UI attributes such as `title`, `aria-label`, and `placeholder`.
- `node scripts/report-i18n-usage.mjs --json` prints machine-readable inventory without pnpm's lifecycle banner. The source scanner recognizes literal keys, direct `t`/`translate` template and concatenation families, and i18next plural suffixes. Keys assembled into variables, indirect references, and runtime payloads remain unresolved; a candidate is not proof that removal is safe. CI runs the report with `continue-on-error` rather than treating it as a deletion gate.

## UI smoke test (web)

The most reliable interactive validation path today is the web build:

```bash
pnpm run build:web
pnpm run preview:web
```

Then drive the preview with any Playwright client (the Playwright MCP, a
Playwright CLI wrapper, or a short script): open `http://127.0.0.1:4173/`,
take an accessibility snapshot, and save screenshots under the gitignored
`output/playwright/` directory, for example
`output/playwright/lingua-web-validation.png`.

Desktop-only paths such as native Go/Rust execution, packaged auto-updates, and local plugin discovery still need targeted desktop validation — see the smoke section below.

### Refreshing the launch-story gallery

The six screenshot pairs on the marketing home page are not hand-captured. Each
one is a deterministic Playwright artifact: `website/src/data/v1-showcase.json`
names the spec that produces it (`spec`), where that spec writes it (`sources`,
under the gitignored `output/playwright/`), and the renamed copy the site ships
(`images`, under `website/public/screenshots/v1.0/`).

```bash
pnpm run test:e2e:web                           # regenerate every capture
pnpm --dir website run sync:showcase-evidence   # copy into the gallery, record digests
```

Then review the PNG diff and commit the images together with
`website/src/data/v1-showcase.integrity.json`. The sync re-encodes each PNG
losslessly when that is smaller, so dense frames fit the website's 200 KiB
per-image budget; `--check` compares decoded pixels, so the re-encode never
reads as drift.

`website/tests/v1LaunchStory.test.mts` then asserts the shipped PNGs against
those recorded digests. It needs no evidence, so it runs everywhere, including
the PR gate in `ci.yml` § Website gates.

`pnpm --dir website run check:showcase-evidence` compares the shipped PNGs
against your local evidence. It is machine-local by construction — the evidence
is gitignored, so it is a clean no-op on a fresh clone and in CI.

That verifier was once removed because the captures were not byte-reproducible,
for two distinct reasons, both since fixed:

- **Animations.** The modal's entry fade meant a capture could land at ~99%
  opacity, which shifts high-contrast text pixels by exactly one unit per
  channel — the same page yielded two stable digests. Every evidence spec now
  screenshots with `animations: 'disabled'`, which fast-forwards finite
  animations and freezes infinite ones (there is a `glow-pulse` loop that a
  plain screenshot catches at arbitrary phase).
- **Measured durations.** The notebook cell badge and HTTP response meta render
  real wall-clock numbers that differ every run. Specs pin them through
  `src/renderer/testing/e2eDurations.ts` (an init-script flag the production
  build compiles away) instead of masking pixels or faking the page clock.

Two more sources fell in the same pass: the seeded welcome tab mounts
asynchronously and raced the capture (pinned by
`waitForSeededWorkspaceSettled`), and Playwright parks the pointer on the last
click, leaving hover styling half-applied on a toolbar button (pinned by moving
the mouse to a corner and blurring focus before every capture).

Determinism was then measured, not assumed: 15 consecutive identical digests on
four of the six specs. The Monaco-bearing pair (notebook, HTTP) still flips a
handful of antialiased edge pixels by one unit — Chromium-level rounding that
survived pointer parking, focus blur, and frame settling — so `--check`
compares those within a strict tolerance: a delta of 1 per channel is
invisible and ignored, and at most 24 pixels may differ by 2 or 3. A stale gallery differs by thousands of pixels at
full contrast; noise cannot hide drift, and drift cannot pass as noise. If you
add an animation, a timestamp, or any measured value to a captured surface,
re-prove determinism before trusting `--check`.

One trap remains when refreshing: `output/` holds whatever that machine last
generated, which can easily be *older* than what shipped — compare timestamps
before overwriting. To adopt an already-correct gallery without copying
anything, run `pnpm --dir website run record:showcase-evidence`.

Never hand-edit a digest to make the test pass; that turns the lock into a
rubber stamp.

### Refreshing the landing-page tour

The tour frames follow the same pipeline through a second manifest,
`website/src/data/tour-showcase.json`, captured in both locales by
`tests/e2e/tourVisual.spec.ts`:

```bash
node scripts/run-playwright-web-validation.mjs tests/e2e/tourVisual.spec.ts
pnpm --dir website run sync:tour-evidence
```

`website/tests/tourShowcase.test.mts` asserts the recorded digests and that each
locale points at its own frames. The AI shot (`ai-explain*.png`) comes from the
same spec with a mocked endpoint; a hand capture against a local model such as
Ollama can replace it, at the cost of byte reproducibility.

## Curated project template runtime smoke

The structural template tests prove schema, path, license, and catalog
invariants. Use the runtime smoke when changing a curated multi-file scaffold:

```bash
pnpm run smoke:project-templates
```

The runner creates an isolated directory for every catalog entry, writes the
exact files users receive, installs the dependencies declared by the generated
project, and exercises its meaningful path:

- Express and FastAPI start on an ephemeral loopback port and their `/hello`
  responses are checked.
- The Node CLI parses a real `--name` argument.
- The React starter type-checks, builds, and serves through Vite; the compiled
  asset must contain the curated Counter component.
- The Python data starter runs against pandas and checks its computed summary.

Each Python project gets its own virtual environment, and each Node project
gets its own `node_modules`; there is no dependency on Lingua's transitive
packages. The command therefore needs package-registry access and a working
`python3` with `venv`. Override the interpreter with
`pnpm run smoke:project-templates -- --python /path/to/python`.

The machine-readable result is written to
`output/project-template-smoke/project-template-smoke-summary.json`. CI runs
the same command and uploads that artifact even when a template fails, so a red
check includes the install, command, response, duration, stdout, and stderr
needed to reproduce it.

## Desktop dev and validation

Use the desktop launcher when you need the real Electron app without building a packaged release:

```bash
pnpm run dev:desktop
```

What it does:

- starts the renderer dev server on the URL expected by the current desktop bundle
- launches the Electron app from the repository root
- shuts the local renderer server down automatically when Electron exits

Dev launchers store their data in a separate `Lingua Dev` profile, and builds made with `package:desktop` or `make:desktop*` use `Lingua Local` and the `com.lingua.app.local` bundle id, so neither can change the installed app's license, consent or approvals, or be opened in its place. Neither registers the `lingua://` handler unless `LINGUA_DEV_PROTOCOL_CLIENT=1` is set.

If `src/main` or `src/preload` changed and the existing `.vite/build` bundle may be stale, resync those artifacts once before launch:

```bash
pnpm run dev:desktop:sync
```

Useful flags:

```bash
# Reuse an already-running matching renderer server instead of owning it
pnpm run dev:desktop -- --reuse-server

# Auto-close Electron after a few seconds (useful for smoke automation)
pnpm run dev:desktop -- --exit-after-ms 4000
```

The launcher avoids rebuilds during normal renderer-focused desktop testing. A resync is only needed when `main` or `preload` code changes, or when `.vite/build` is missing. The Vite configs use `.mts` so the standard dev/build flow stays on Vite's supported ESM config path and avoids the deprecated CJS Node API warning.

Advanced launcher toggles:

| Name                             | Used by                                           | Purpose                                                                                          |
| -------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `LINGUA_RENDERER_URL`            | `scripts/run-electron-desktop.mjs`                | Default renderer URL when `--renderer-url` is not passed.                                        |
| `LINGUA_ELECTRON_LAUNCHER`       | `scripts/run-electron-desktop.mjs`, desktop smoke | Force Electron launch mode: `direct` or macOS `open` via LaunchServices.                         |
| `LINGUA_DEV_SESSION_SKIP_LAUNCH` | `dev:web:pro`, `dev:desktop:pro`                  | Print the throwaway license material without starting the target app. Useful for scripted tests. |
| `LINGUA_DEV_PROTOCOL_CLIENT`     | `src/main/index.ts`                               | Set to `1` to let a dev or local build register the `lingua://` handler for deep-link testing.   |

## Testing Pro locally

Fast paths:

```bash
pnpm run dev:web:pro                          # tier=pro, valid 30 days
pnpm run dev:desktop:pro --tier team --days 7 # both commands take these flags
```

Both commands mint a throwaway dev public key + signed token, print the token to the terminal, and start the target surface with `VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK` already wired in. Copy the token into **Settings → Account → License → Paste a license token** to unlock Pro locally. The status pill changes to `Active` and `useEntitlement(...)` returns true.

To go back to Free, click **Remove license** in the same section, or on web run `localStorage.removeItem('lingua-license')` and reload. The desktop launcher uses the `Lingua Dev` profile, so the token never touches the installed app's license.

`dev:web:pro` binds Vite to port 5174 with `--strictPort`. If that port is already in use, stop the old web server and run the command again; otherwise the printed token would belong to a fresh keypair while the browser might still be pointed at an older server.

The desktop wrapper also forwards the managed-launcher flags you already use on `dev:desktop`:

```bash
pnpm run dev:desktop:pro --sync-main --exit-after-ms 4000
```

If you need the keypair + token as data for CI or a custom local workflow:

```bash
node scripts/mint-dev-license.mjs --tier pro --days 30 > dev-license.json
export VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK="$(jq -r .publicKeyJwk dev-license.json)"
pnpm run dev:desktop
```

Notes:

- The keypair is session-scoped. Once the dev server stops, the private key is gone — mint again for the next session.
- `--days 0` leaves no remaining support window. For `pro_lifetime`, it
  immediately exercises the non-blocking included-updates-lapsed notice;
  use a time-bound tier such as `pro` to smoke grace/expiry handling.
- Do not commit `dev-license.json`, and never paste the private key (`privateKeyJwkDoNotShip`) into the app.
- Tests mint tokens in-process with `tests/__fixtures__/license.ts`. Never import that module from app code.

## Desktop smoke validation

Use the repeatable Electron smoke workflow when you need a contributor-friendly UI pass instead of ad hoc manual clicks:

```bash
pnpm run smoke:desktop:stagewright
pnpm run smoke:desktop
```

`smoke:desktop:stagewright` is the lightweight MCP check for desktop UI
surfaces: it syncs main/preload, launches Lingua through Electron
Stagewright, captures an accessibility snapshot + screenshot, and fails on
renderer console errors. See
[`docs/runbooks/electron-stagewright-desktop-validation.md`](./runbooks/electron-stagewright-desktop-validation.md)
for setup and agent-driven MCP usage.

Use `smoke:desktop` when you need the full native-runtime matrix.

What it does:

- resyncs `main` and `preload`
- launches the real Electron app against the renderer dev server
- runs a built-in smoke flow across JavaScript, TypeScript, Python, Go, and Rust
- captures per-language screenshots and a JSON summary under `output/playwright/desktop-smoke`

The production renderer keeps only a lightweight bridge check for this flow.
The smoke cases and artifact orchestration load after Electron injects the
desktop-smoke bridge. If that runner chunk cannot load or start, the renderer
reports `finish(false)` immediately so CI fails without waiting for the outer
watchdog.

Failure artifacts:

- `output/playwright/desktop-smoke/desktop-smoke-summary.json`
- one screenshot per exercised language

If Go or Rust toolchains are missing locally, the smoke run fails with captured artifacts instead of silently skipping those languages.

Variants:

```bash
# Offline-mode regression (no network)
pnpm run smoke:desktop:offline

# Packaged-app smoke against out-builder/ (release-blocking gate)
pnpm run smoke:desktop:packaged
```

The packaged variant runs against the app `pnpm run make:desktop` writes to `out-builder/` (`out-builder/mac-arm64/lingua.app` on Apple silicon) and is the gate the release workflow runs before publishing artifacts.

### Packaged project tests (host Node)

Project suites use **host Node.js**, not the Electron executable. Do not enable
`RunAsNode` to make Vitest/Jest work. Install Node and the project's own test
framework dependencies, then choose Detect again in the Tests tab.

On macOS, after `pnpm run package:desktop`, run this targeted smoke with an
installed Jest entrypoint (the root already supplies Vitest):

```sh
node scripts/smoke-packaged-project-tests.mjs \
  out-builder/mac-arm64/lingua.app /absolute/path/to/jest/bin/jest.js
```

Use `out-builder/mac/lingua.app` on Intel. A separate, disposable npm fixture
can supply Jest; do not add it to application production dependencies or run
untrusted install scripts. The smoke creates its own project and profile,
executes actual Vitest and Jest suites through the packaged IPC bridge, checks
that Node is not Electron, and proves Stop removes the child process. It reads
and asserts the release fuse wire without modifying it. Chromium CDP is opened
on a temporary loopback port for automation; Node CLI inspection remains fused
off. Fixtures/profile are removed and the app is closed on exit. Evidence is
written under `output/playwright/packaged-project-tests/`. This is local
packaging evidence, not production signing or notarization validation.

Smoke-only environment knobs:

| Name                                   | Purpose                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LINGUA_SMOKE_TIMEOUT_MS`              | Overrides the smoke watchdog timeout. Release CI uses this for slow first boot of signed/notarized macOS apps.                                                                      |
| `LINGUA_SMOKE_ARTIFACT_DIR`            | Artifact directory passed from the smoke runner into the Electron app. Defaults under `output/playwright/desktop-smoke`.                                                            |
| `LINGUA_SMOKE_USER_DATA_DIR`           | Artifact-local userData directory set by the desktop and Stagewright smoke harnesses so they do not contend with an already-open installed Lingua.app for the single-instance lock. |
| `LINGUA_DESKTOP_SMOKE_OFFLINE`         | Equivalent to the `--offline` flag; blocks non-loopback network requests in the desktop smoke run.                                                                                  |
| `LINGUA_DESKTOP_SMOKE_PACKAGED_SUBSET` | Internal packaged-smoke subset flag set by `scripts/run-desktop-smoke.mjs`; do not set manually unless debugging that harness.                                                      |
| `LINGUA_DESKTOP_SMOKE_SQL_LOCAL`       | `native` or `wasm`: after the language cases, run Local SQL timings on five million rows on that engine and write `desktop-smoke-sql-local.json` with per-process memory.        |

## Shell layout behavior

- The desktop shell persists the resized widths for the sidebar, editor/results split, and editor/console split.
- The explorer sidebar keeps a practical desktop width and uses a larger drag target so the separator remains easy to grab.
- Below the compact shell breakpoint, the sidebar stops compressing the editor and opens as an overlay drawer instead.
- Crossing into the compact width hides an open sidebar instead of opening the drawer over the editor, moving keyboard focus from the explorer to its toggle; widening again restores the sidebar as it was before compact, and a drawer still open at that moment becomes the sidebar.
- `Cmd+B` / `Ctrl+B` toggles the same sidebar state; in compact mode that means open or close the drawer. On a Utilities tab it opens and closes the tool list, which otherwise folds to a 56 px icon rail; on the SQL tab it folds the SQL Explorer to its 44 px rail.
- The compact drawer can also be dismissed by clicking the backdrop, pressing `Escape`, or using the close button.
- Opening a file or switching to an existing tab from the compact explorer closes the drawer so the editor regains the viewport immediately.
- When the compact drawer opens, focus moves to the close button and returns to the previous control after dismissal.
- While the compact drawer is open, keyboard focus stays trapped inside the drawer and the rest of the shell becomes inert; page scrolling stays locked until the drawer closes.
- If the shell widens while the compact drawer is open, the explorer hands focus back into the persistent sidebar and clears the temporary modal state automatically.

## Build commands

### Desktop packages

```bash
pnpm run make:desktop:mac
pnpm run make:desktop:linux
pnpm run make:desktop:win
```

Artifacts are written to `out-builder/`.

### Web build

```bash
pnpm run build:web
pnpm run preview:web
```

The local web build defaults to `/` as its base path. The Cloudflare Pages deployment workflow builds `dist/web` for the subdomain root at `app.linguacode.dev`; `linguacode.dev` remains reserved for the dedicated marketing/download site.
Before Pages promotion, the workflow uploads the versioned DuckDB and Ruby WASM
objects and streams each public response through
`scripts/verify-web-runtime-mirror.mjs` against its local source file. HTTP,
CORS, MIME, redirects, and SHA-256 must all pass; see
[`runbooks/r2-web-runtime-setup.md`](./runbooks/r2-web-runtime-setup.md).

Production web builds keep Pyodide same-origin in `dist/web/pyodide/`, but
route oversized DuckDB and Ruby WASM files through
`VITE_LINGUA_WEB_RUNTIME_BASE` because Cloudflare Pages rejects individual
assets above 25 MiB. Local dev leaves that variable unset and Vite serves the
runtime files from `node_modules` / the runtime-asset middleware.

#### Heap for the same-origin e2e build

`pnpm run test:e2e:web` builds the web app with
`LINGUA_WEB_RUNTIME_SAME_ORIGIN=1` so the Playwright suite never fetches
from the R2 mirror (its CORS allowlist only admits the production origin).
That shape emits the 39 MB DuckDB and 30 MB Ruby WASM as build assets on
top of the 14 MB esbuild WASM, the Monaco TypeScript worker and the raw
`.d.ts` strings, which is enough to exhaust Node's default old-space heap
(the build dies with exit code 137). Run it with
`NODE_OPTIONS=--max-old-space-size=8192`; CI sets the same value on the e2e
job. The production-shape `pnpm run build:web` does not need it because the
`__LINGUA_*_WASM_URL__` defines let rolldown drop the same-origin branch
and never emit those assets.

#### Visual snapshots

`pnpm run test:visual:web` builds the same e2e bundle and runs
`tests/visual/` with `playwright.visual.config.mts`. Baselines depend on the
operating system's font rendering, so they live per platform under
`tests/visual/__screenshots__/<platform>/` and the suite stays out of the CI
e2e job. Run it before and after a change to shared tokens or components,
read the diffs in `output/playwright/visual/`, and refresh the baselines with
`--update-snapshots` once the change is intended:

```bash
NODE_OPTIONS=--max-old-space-size=8192 pnpm run test:visual:web --update-snapshots
```

### Brand assets

The app icons, favicons, wordmark SVGs and the website's press copies are
generated by `scripts/brand/generate-brand-assets.mjs`; never edit them by hand.
`assets/brand/README.md` documents the construction, minimum sizes and the
regeneration steps, and `tests/scripts/brandAssets.test.ts` fails when a
committed asset drifts from the generator.

```bash
node scripts/brand/generate-brand-assets.mjs
```

## Automation and delivery

- CI runs web build, type checking, linting, tests, i18n guards, changelog/version guard, third-party license policy, and high-severity audit checks.
- Cloudflare Pages deploy is manual or release-orchestrated via the `Deploy web build to Cloudflare Pages` workflow and serves `app.linguacode.dev` from the root path. Before the Pages upload, the workflow mirrors the versioned DuckDB/Ruby WASM runtime files to the public R2 `web-runtime/` prefix, verifies their CORS headers for `https://app.linguacode.dev`, and fails if any `dist/web` asset remains above the 25 MiB Pages limit. Each deploy uploads a `cloudflare-deploy-validation` artifact with the Wrangler log, runtime-asset evidence, app-shell check, service-worker update-endpoint bypass check, and `/web/version` response.
- GitHub Release publishing is manual via the `Release` workflow, which takes a stable tag (`release_tag`, in the form `vX.Y.Z`), creates that tag from `main`, and publishes from it. Per-target switches (`release_macos`, `release_windows`, `release_linux`, `release_cli`, `release_web`) leave a platform out of a run, and `release_skip_packaged_smoke` skips the packaged-app smoke.
- Update server deployment is manual via the `Deploy Update Server` workflow.
- The release workflow runs exact release-tag changelog validation, the production dependency audit, release compliance artifact generation, per-platform build gates, Linux package install/smoke/uninstall validation, checksum generation/re-verification, draft GitHub Release upload, and optional web deploy from the validated release tag.
- Packaged macOS, Windows, and Linux builds use electron-updater against the
  stable GitHub Release channel. Drafts receive static manifest/structure checks
  plus manual candidate installation; the real previous-to-current updater
  smoke runs immediately after promotion. See
  `docs/runbooks/desktop-update-draft-validation.md`.
- The active production release/update channel policy is stable-only; prerelease tags are rejected by the release workflow.

For the full release operator checklist and required secrets, see [`RELEASE.md`](../RELEASE.md). For the public-release security sign-off, see [`docs/RELEASE_SECURITY.md`](./RELEASE_SECURITY.md).


## Manual desktop smokes

The `scripts/smoke-*.mjs` files below are run on demand, after building the
desktop bundles; CI does not run them. Each drives the real Electron
main/preload with an isolated profile and removes its own fixtures.

| Script | Exercises |
| --- | --- |
| `smoke-shell-navigation.mjs` | window, navigation and external-link boundaries |
| `smoke-origin-migration.mjs` | stored data moving to the current app origin |
| `smoke-sql-local-crash.mjs` | recovery after the native SQL engine dies |
| `smoke-worker-csp.mjs` | worker and WASM loading under the packaged CSP |
| `smoke-startup-failure.mjs` | the startup failure dialog in EN and ES |
| `smoke-project-test-output.mjs` | project-test output order |
| `smoke-node-preparation.mjs` | cancelling a run while it is being prepared |
| `smoke-native-lifecycle.mjs` | process-tree cleanup on Stop, window close and quit |
| `smoke-rust-cancellation.mjs`, `smoke-go-cancellation.mjs` | stopping a compile or a native binary |
| `smoke-lsp-navigation.mjs` | Go and Rust definition and references through real language servers (`--fixture-servers` uses bundled fakes, `--packaged` targets the packaged app) |
| `smoke-notebook-documents.mjs` | saving and reopening notebook documents on disk (`--packaged` targets the packaged app) |

### Shell navigation smoke

After `pnpm run build:desktop-bundles`, run:

```sh
node scripts/smoke-shell-navigation.mjs [path-to-electron-executable]
```

This runs the real main/preload and built renderer in fresh profiles, first on
`app://lingua` and then from a temporary loopback server. It asserts document-only
navigation and redirect rejection, permitted reload/fragments, preserved EN/ES
rendering, and zero renderer console errors. Results and screenshots are written
to `output/playwright/shell-navigation/`; the owned profiles and server are cleaned
up. It does not use the installed application's profile or claim release-package
fuse/signing coverage; packaged acceptance remains a separate gate.

### Origin migration smoke

After `pnpm run build:desktop-bundles`, run:

```sh
node scripts/smoke-origin-migration.mjs [path-to-electron-executable]
```

It seeds a fresh profile with the current main process pointed at the built
`index.html` on `file://`, the way builds before `app://lingua` stored their
data, adds Spanish settings and origin private files, then launches the current
build. It asserts every key and file arrives byte for byte, the UI comes up in
Spanish, `fetch('file://…')` is refused, later launches neither migrate again
nor roll data back, the V8 code cache fills, and the `file://` copy still opens
in the older layout, with zero unexpected renderer console errors. Results go to
`output/playwright/origin-migration/`; the profile is removed.

### Local SQL engine crash smoke

After `pnpm run build:desktop-bundles`, run:

```sh
node scripts/smoke-sql-local-crash.mjs [path-to-electron-executable]
```

It opens the native Local SQL engine through the preload bridge, kills the
`Lingua local SQL` process with SIGABRT while idle and with SIGSEGV during a
query, and asserts the window stays, the in-flight query answers `engine-gone`,
and the next open starts a new engine that answers. It needs a build that ships
DuckDB's binding for the platform. Results go to `output/playwright/sql-local-crash/`.

### Worker CSP smoke

After `pnpm run build:desktop-bundles`, run:

```sh
node scripts/smoke-worker-csp.mjs [path-to-packaged-executable]
```

Without an argument it launches the built main process with the Electron
binary; with the packaged app's executable it drives that build over Chromium
CDP, since its fuses refuse the Node inspector. It checks that every worker
entry arrives with the CSP `src/main/workerCsp.ts` lists for it, that Chromium
refuses remote scripts and fonts in each kind of worker while runtime workers
still reach the network, that JavaScript, Python, Ruby, Go, DuckDB and the diff
worker run through their own protocols under Allow and Block, and that Monaco's
workers still mark a syntax error in English and Spanish, with zero unexpected
console errors. Results and screenshots go to `output/playwright/worker-csp/`;
the profile is removed.

### Startup failure smoke

After building desktop bundles:

```sh
node scripts/smoke-startup-failure.mjs [path-to-electron-executable]
# Interactive native dialog verification; dismiss OK to finish each run:
node scripts/smoke-startup-failure.mjs --show-dialog=en
node scripts/smoke-startup-failure.mjs --show-dialog=es
```

The unattended pass asserts no IPC/window registration in a refused secondary
instance, one safe EN/ES diagnostic and exit 1 on initialization or missing HTML,
the real thirty-second hanging-load deadline (through the development-server
path; packaged documents allow two minutes), and clean quit during loading.
Fault injection lives only in disposable fixture bootstraps, not production flags.
It writes `output/playwright/startup-failure/` evidence and removes its profiles.
The expected failure diagnostic is intentional; unexpected errors still fail
normal shell smoke. Interactive runs allow two minutes to inspect and dismiss the
dialog. This does not replace normal rendering or release-package acceptance.

### Project-test observed-output smoke

After building desktop bundles (`pnpm run build:desktop-bundles`), run
`node scripts/smoke-project-test-output.mjs [path-to-electron-executable]`.
It launches the real main/preload with a local Vite renderer, an isolated profile,
and a disposable project whose host Node process emits interleaved stdout/stderr.
It opens the Tests dock tab from the Explorer's Tests row, runs all tests with the
output expanded, and checks that the live output reads `first`, `warning`, `last`
while the run is still going, that the run ends failed with the same final
order, and that a later passing run recovers. It covers EN/light and ES/dark,
1024/1280/1440 widths and native 100/125/200% zoom, requiring the output to stay
inside the window and uncovered, with zero renderer errors.
Screenshots and results are in `output/playwright/project-test-output-ui/`.
The picker is stubbed to the explicit fixture; execution and IPC are not stubbed.
This complements the packaged Vitest/Jest and release-fuse smoke, not replaces it.

### Native preparation cancellation smoke

After building desktop bundles, run
`node scripts/smoke-node-preparation.mjs [path-to-electron-executable]`.
The isolated Electron fixture runs actual esbuild, holds its continuation, stops
that run, starts a real newer Node child, and then releases the old compiler.
It verifies that the cancelled source never writes its sentinel and that Stop
still kills the newer PID, with zero renderer console errors. Only the compiler
continuation is controlled; native IPC/process execution is real. Evidence is
written to `output/playwright/node-preparation/` and owned fixtures are removed.

On POSIX, the same smoke also holds a real host-runtime version probe after IPC
reaches main for Node, Ruby, Deno and Bun, then stops and releases it. All four
runtimes must be installed for their subsequent real execution recovery checks. The cancelled source must never execute,
and a later native run must succeed. The executable fixture is isolated and bounded;
Windows exercises the platform-independent ownership checks in unit CI instead.

The same preparation smoke also exercises project tests through a real picker-granted
capability. It holds a real canonical-path result during authorization, then holds a
real Node version probe during framework discovery. Both phases assert Stop prevents
execution; duplicate identities are rejected, same-root concurrent discovery is
busy, and a final project run recovers. The filesystem hook and PATH change are
restricted to the isolated Electron process and restored in cleanup.

`node scripts/smoke-native-lifecycle.mjs` runs the real Electron main/preload with
installed Node, Ruby, Deno and Bun on POSIX. All four sources ignore TERM; Node
also launches a grandchild. An observer around the real child spawn records PIDs
without replacing execution. The smoke verifies Stop followed by window closure,
app quit, complete process-tree disappearance and, on macOS, recovery in a new
window of the same app. It uses an isolated profile, bounds waits, checks zero
renderer errors and cleans only its own captured PIDs/fixtures. Windows exercises
the same lifecycle regressions, the taskkill contract and real Node parent/grandchild
termination in platform CI.

#### Rust cancellation smoke

`node scripts/smoke-rust-cancellation.mjs` exercises the installed Rust compiler
through real Electron/main/preload and the Run/Stop UI. It uses a disposable
profile and locally signed Pro license, with issuer URLs disabled in both build
and runtime configuration. No entitlement or execution stub is installed.
The POSIX wrapper cases stop real processes during toolchain probing and
compilation, assert no cancelled source runs, and check private directory cleanup.
The UI pass covers native binary Stop, compilation failure and successful recovery
in EN/light and ES/dark, at three widths and 100/125/200 percent zoom, with console
errors rejected. Evidence is written under `output/playwright/rust-cancellation/`.
Windows process-tree behavior is covered by the separate Windows CI fixture.

This smoke builds temporary-key desktop bundles. Run
`node scripts/build-desktop-bundles.mjs` afterwards before using production
packaging or bundle-audit evidence; it does not create or publish a package.

#### Go compiler and WASM cancellation smoke

`node scripts/smoke-go-cancellation.mjs` uses the installed Go toolchain and a
real Electron classic WASM worker. Controlled executable wrappers hold the
version probe, GOROOT probe and build separately; Stop must reap each process,
return no executable artifact and remove the compile directory. The UI pass
observes actual worker messages/termination, then verifies compilation failure
and recovery in EN/light and ES/dark at the same width/zoom matrix as the Rust
smoke. Results and captures live under `output/playwright/go-cancellation/`.
Its signed license, issuer isolation, disposable-profile cleanup and subsequent
production-bundle rebuild requirements are the same as the Rust smoke above.
