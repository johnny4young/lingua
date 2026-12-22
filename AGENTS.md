# AGENTS.md

Canonical guidance for any agent (Claude Code, Cursor, Codex, Aider,
Cline, etc.) working in this repository. `CLAUDE.md` at the repo root is
a symlink to this file so Claude Code's auto-loader picks it up
transparently — edit this file, not the symlink.

## Read on arrival

Before making non-trivial changes, open these files (in order).

1. This file — routing, skill preferences, landmines, UI validation,
   commit rules.
2. `docs/ARCHITECTURE.md` — project lifecycle, IPC filesystem bridge,
   and watch-state model.
3. `docs/CAPABILITY_MATRIX.md` — which execution class (browser WASM,
   browser interpreter, WebContainer, desktop native, hybrid) owns
   each capability today. Do not propose WASM-first migrations
   outside the promotion rules there.
4. `src/renderer/README.md` — renderer folder map and state ownership.

## Routing

- Renderer and shared TypeScript/React work: review against `src/renderer/README.md` and the UI verification rules below.
- Electron main/preload code, IPC handlers, Vite configuration, workers, and local toolchain integration: review against `docs/ARCHITECTURE.md`.
- Cutting a release: follow `docs/RELEASING.md` step by step; `RELEASE.md` is its acceptance gate.
- If a `typescript-react-reviewer` or `node` skill is installed in the current client, use it for the matching surface; otherwise the two lines above are the review contract.

## Landmines

- Do not describe plugin support as a finished user-facing extension system until the typing and UI flows go beyond the built-in language set.
- If a change touches shortcuts, execution behavior, or workflow behavior, update the related docs in the same change.
- Keep ticket IDs and private planning labels out of source, tests, commit messages, and public documentation. Describe the behavior or invariant directly instead.
- **Vite env consumers — audit ALL THREE configs.** When a change introduces a new consumer of `import.meta.env.VITE_*` (renderer / web) or of a build-time `process.env.LINGUA_*` (main `define`), it must be wired into every Vite config that reaches a packaged surface, not only the one where the bug first showed up. Concretely:
  - `vite.web.config.mts` and `vite.renderer.config.mts` need `envDir: __dirname` so repo-root `.env` / `.env.production` actually substitute `import.meta.env.VITE_*` defines into their bundles.
  - `vite.main.config.mts` needs the function form of `defineConfig` calling `loadEnv(mode, __dirname, '')` because main reads from `process.env` at config-load time, BEFORE Vite's automatic env loading runs.
  - **`dev:desktop:pro` and `dev:desktop:prod` mask both gaps** by injecting the var via `process.env` before spawning, so dev paths cannot detect this regression. Validate end-to-end with a packaged `pnpm run make:desktop` build and a paste, not just the dev launchers. An earlier fix covered only the web symptom; the renderer and main gaps only surfaced when the packaged .app rejected every paste with `no-public-key`.
  - **This landmine is now partially mechanized**: `tests/build/envDefineWiring.test.ts` fails CI when a `__LINGUA_*__` define is consumed by a surface whose config never provides it, when `envDir` drifts off the repo root in the renderer/web configs, or when `vite.main.config.mts` stops using the shared four-source cascade (`build/resolveEnv.mts`). New env-sourced main defines MUST go through `resolveBuildTimeEnvVar`. The packaged-build validation advice above still applies for anything the resolved-config check cannot see (dev-launcher injection, electron-builder packaging).

- **Dependency pins live in `pnpm-workspace.yaml`, and a pin is not the same
  as a patched pin.** pnpm 11 enforces the `overrides` block in
  `pnpm-workspace.yaml`; the `pnpm.overrides` block in `package.json` is an
  npm-compat mirror asserted by `tests/build/depFreshness.test.ts` and editing
  it alone is a no-op (`pnpm install` answers "Lockfile is up to date"). Keep
  both in sync, and when auditing, compare each pinned version against the
  CURRENT advisory range — exact pins on `undici` and `brace-expansion` had
  both frozen those packages on versions later advisories moved past.
- **A root override does not reach `website/`, `license-server/`, or
  `update-server/`.** Those are independently locked sub-projects — `website/`
  is standalone npm (its own `package.json` + `package-lock.json`), the two
  Workers are separate pnpm projects. Bumping `pnpm-workspace.yaml` leaves
  their lockfiles exactly where they were. CI audits all three in one step
  (`ci.yml` § Independent production dependency audits) that runs every audit
  and only then fails, so read the WHOLE step log: one red graph no longer
  hides another, but the step stays red until every graph is clean. When
  patching an advisory, grep every lockfile for the package and regenerate
  each affected sub-project with ITS OWN package manager — `npm --prefix
  website install --package-lock-only` for the site (use the CI npm major,
  `npx -y npm@11`, because npm 10 drops the `libc` selectors on native
  optional packages), `pnpm --dir <sub> install --lockfile-only` for a
  Worker. `js-yaml` needed the root pin AND the website pin.
- **`pnpm audit --prod` cannot see what Vite bundles.** It reads package.json
  `dependencies` only, while the main/preload graphs are inlined into
  `.vite/build/main.js`. A devDependency imported by `src/main/**` ships to
  users with the production gate green — this is how `undici` shipped
  vulnerable. `pnpm run check:bundled-audit` now blocks that class in CI and
  release; if you add a runtime import to main or preload, that gate is what
  covers it. See `docs/RELEASE_SECURITY.md` § Bundled dependency audit gate.
- **Check the license before bringing in third-party code.** Never copy code
  from GPL or AGPL projects; read them for ideas only. A new runtime
  dependency must pass `pnpm run check:licenses`, and its notice belongs in
  `THIRD_PARTY_NOTICES.md`. If GPUI (Apache-2.0) is ever adopted, never depend
  on or copy Zed's GPL-3.0 crates `ui`, `theme`, `editor`, `component`,
  `terminal` or `terminal_view`.

## UI verification — MANDATORY when the diff touches user-facing surfaces

**Hard rule**: any change that touches a React component, a Settings
section, a status notice, a keyboard shortcut, an i18n copy string, or
any other user-facing surface MUST be verified in a running app before
the change is declared done. Tests passing is necessary but not
sufficient — they do not catch runtime render errors, Tailwind class
collisions, store rehydration timing, or i18n interpolation bugs.

Order of preference:

1. **Isolated React component or static HTML artifact** → embedded
   preview. Zero overhead, no server, no Chrome instance.
2. **Web build end-to-end** (`pnpm run preview:web`, port 4173) →
   Playwright MCP with a persistent Chrome instance. This is the
   default for any renderer-side slice. Use `browser_snapshot` over
   screenshots (DOM snapshots cost ~1–3k tokens vs. ~5–15k for a PNG
   and stay queryable). Always end the pass with
   `browser_console_messages({ level: 'error' })` — zero errors is
   the gate.
3. **Electron shell** (fallback when the change only works in desktop
   — IPC handlers that have no web stub, `crashReporter` boot,
   `protocol.registerFileProtocol`, etc.) → prefer the configured
   Electron Stagewright MCP for agent-driven desktop UI checks
   (snapshot/find/expect, screenshot, and console logs). Run
   `pnpm run smoke:desktop:stagewright` for the lightweight MCP launch
   + snapshot + zero-console-errors gate. Use `pnpm run smoke:desktop`
   when you need the full native runtime matrix (JS, TS, Python, Go,
   Rust), offline mode, or packaged-release coverage. Only reach for
   MCP `computer-use` when a flow genuinely can't be scripted — it's
   the most expensive tier in tokens and time.
4. Avoid raw screenshot + click-by-pixel flows. Last resort for
   native targets with no scriptable alternative.

Minimum smoke pass for a renderer-side slice:

- Start `pnpm run preview:web` in background, navigate to
  `http://localhost:4173/`.
- Open the surface the change touched. Exercise the happy path plus
  the primary error path.
- Flip `lingua-settings.language` to `es`, reload, re-exercise — at
  least confirm the changed strings render without missing keys.
- Assert `browser_console_messages({ level: 'error' })` is 0 at the
  end of the pass.
- Kill the preview server before closing out.

Skip live UI verification only when there is no user-facing behavior change
and the diff falls entirely within these exempt categories: documentation/ADR/
tests, shared helpers with component-test coverage, or dependency updates with
no behavior delta. When in doubt, run the applicable smoke.

Changes to desktop runtime behavior, including main-process IPC, require the
applicable Electron smoke when web cannot exercise the behavior. Never skip
both tiers silently. An available equivalent harness may supply the same live
assertions, EN/ES coverage, and zero-console-errors evidence when the preferred
MCP is unavailable; static tests are not a substitute. Report the actual harness
and any blocked validation rather than claiming an unavailable tool ran.

## Workflow conventions

- Run `pnpm test -- --run` and `pnpm run preflight` before declaring a
  slice done. Preflight runs the static CI gates (changelog, tsc for src and
  test guards, lint, both i18n guards, knip) and reports every failure;
  add `--full` when the change can move the web bundle budget. The
  versioned pre-push hook (`.githooks/pre-push`, wired by `pnpm install`)
  runs the default set; `git push --no-verify` skips it once.
- Every `feat`, `fix`, `perf` or breaking commit needs a CHANGELOG.md entry
  for the next version or a `Changelog: none` body line. Commits that touch
  only `.github/`, `.githooks/`, `docs/`, `tests/` or root Markdown are
  exempt.
- The root `tsconfig.json` includes `src/**` only, and `pnpm test` runs
  vitest in transpile-only mode, so neither default gate type-checks
  files under `tests/`. A `// @ts-expect-error` in a test is therefore
  inert as a gate unless it is also wired into a real tsc program. When a
  test's purpose IS a compile-time assertion (branded-id swap guards,
  type-level fixtures), add it to `tsconfig.test.json` and rely on
  `pnpm run typecheck:tests` (`tsc --noEmit -p tsconfig.test.json`, also a
  CI step). Prove the lock by temporarily breaking the type and confirming
  the gate goes red. Do not widen `tsconfig.test.json` to all of `tests/**`
  at once — widen it one directory per change, fixing strictness errors
  rather than silencing them (see the header comment in `tsconfig.test.json`
  for the current directory list and rules). The first compile guard lives in
  `tests/main/projectCapabilitiesBrand.test.ts`; `pnpm test` alone does
  not enforce it, which is why `typecheck:tests` is on the list above.
- Web builds: `pnpm run build:web`. Desktop dev: `pnpm run dev:desktop`.
- **Probes share five macOS runners with every repository on the account.**
  A temporary or diagnostic workflow, or a dispatch used as one, always sets
  `timeout-minutes`; one that fans out (a matrix, repeated runs) also sets
  `strategy.max-parallel: 2`. Run it between 07:00 and 11:00 UTC when it can
  wait. Release and full-suite runs are not probes.
- Keep scope tight. If a review surfaces something out of scope, flag
  it in the implementation notes rather than expanding the current change.

## Copy style — Spanish locale

Spanish UI strings in `src/renderer/i18n/locales/es/common.json` (and
anywhere else we ship Spanish copy) use **neutral Latin American
Spanish — tuteo**, not rioplatense voseo.

- Imperative: `Pega`, `Copia`, `Toca`, `Explica`, `Ingresa`, `Elige`,
  `Prueba`, `Revisa`, `Suelta`, `Codifica`, `Activa` (tuteo) — not
  `Pegá`, `Copiá`, `Tocá`, `Explicá`, `Ingresá`, `Elegí`, `Probá`,
  `Revisá`, `Soltá`, `Codificá`, `Activá` (voseo).
- 2ps present indicative: `necesitas`, `quieres`, `puedes`, `sabes`
  — not `necesitás`, `querés`, `podés`, `sabés`.
- `tu` / `tus` possessives and indicatives like `vas` / `das` are the
  same in both registers — no change needed.

When adding or modifying ES strings, prefer these forms even if you
are personally more comfortable with voseo. This keeps the product
readable across Mexico, Colombia, Peru, Chile, Spain, and the US
diaspora, not just the Río de la Plata region.

## Testing Pro / paid mode locally

Lingua has no hardcoded "flip to Pro" switch by design — the renderer
only trusts an Ed25519-signed license token verified against a public
key embedded at build time. To exercise Pro-gated UI without the real
issuer, the repo ships two helpers that mint a throwaway keypair +
token for the session.

### Fast path — web: `pnpm run dev:web:pro`

One command starts Vite on `http://localhost:5174` with a fresh dev
public key injected into `VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK` and
prints a signed token to the terminal.

`dev:web:pro` uses Vite `--strictPort` on 5174. If the port is already
occupied, stop the old web server and re-run the command; do not paste
the newly printed token into an older 5174 tab, because that tab was
built with a different public key.

```bash
pnpm run dev:web:pro               # tier=pro, valid 30 days
pnpm run dev:web:pro --tier team --days 7
```

Copy the token printed in the terminal → open the running app →
**Settings → License → "Paste a license token"** → Apply. The status
pill flips to `Active · pro` and `useEntitlement(...)` returns true
everywhere.

Revert: click **Remove license** in the same row, or
`localStorage.removeItem('lingua-license')` + reload. Stopping the
dev server discards the keypair; any previously-applied token becomes
invalid on the next restart.

### Fast path — desktop: `pnpm run dev:desktop:pro`

One command mints a fresh dev public key + token, injects the public
key into the managed desktop launcher, and prints the token you can
paste into Settings → License.

```bash
pnpm run dev:desktop:pro
pnpm run dev:desktop:pro --tier team --days 7
pnpm run dev:desktop:pro --sync-main --exit-after-ms 4000
```

Copy the token printed in the terminal → open the running desktop app
→ **Settings → License → "Paste a license token"** → Apply. The
status pill flips to `Active · pro` and `useEntitlement(...)` returns
true everywhere.

The dev launcher keeps its data in the `Lingua Dev` profile, so this
token never touches the installed app's license.

### Data path — `scripts/mint-dev-license.mjs`

Use this when you need the key and token as data (e.g. desktop-dev,
CI smoke, scripted tests). End-to-end coverage lives in
`tests/scripts/mintDevLicense.test.ts`.

1. Mint the keypair + token:

   ```bash
   node scripts/mint-dev-license.mjs --tier pro --days 7 \
     --issued-to you@local > dev-license.json
   ```

2. Export the public key before starting the target:

   ```bash
   export VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK="$(jq -r .publicKeyJwk dev-license.json)"
   pnpm run dev:desktop    # or: pnpm run dev:web
   ```

3. In the running app open **Settings → License** and paste the `token`
   field from `dev-license.json`.

Notes:

- The keypair is session-scoped. Once the dev server stops, the
  private key is gone — mint again for the next session.
- `--days 0` leaves no remaining support window. For `pro_lifetime`, it
  immediately exercises the non-blocking included-updates-lapsed notice;
  use a time-bound tier such as `pro` to smoke grace/expiry handling.
- **Do not commit** `dev-license.json`, and never paste the private
  key (`privateKeyJwkDoNotShip`) into the app.
- Tests mint throwaway tokens in-process via
  `tests/__fixtures__/license.ts` — never import that module from app
  code.

## Commit attribution — no AI co-authorship

Never add AI co-authorship trailers to commits or PR descriptions
produced in this repo — no `Co-Authored-By: Claude …`, no
`Generated with Claude Code` watermarks, no footers, no signatures.
Applies to every surface: `git commit -m`, heredoc bodies,
`git commit --amend`, `gh pr create`, `gh pr edit`, rebase/squash
messages, and `COMMIT_EDITMSG` files.

Only add attribution if the user explicitly requests it in the same
turn. Implicit or past permissions do not carry over.

## Commit message style

Conventional Commits. No double-quotes and no backticks in commit
messages — they break the heredoc the maintainer uses to commit. Use
hyphen bullets for the body when listing changes.

Scope examples: `feat(settings): …`, `fix(main): …`,
`refactor(licensing): …`, `docs(plan): …`, `test(shared): …`.
