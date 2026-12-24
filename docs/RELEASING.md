# Releasing Lingua — routine path

This is the step-by-step path for cutting a stable `vX.Y.Z` release. It names
the exact commands, workflow inputs, and the points where the maintainer must
say yes. [`RELEASE.md`](../RELEASE.md) stays the acceptance gate: its
validation checklist, promotion evidence record, and rollback plan apply to
every release and are not repeated here.

One release touches five surfaces:

| Surface                                 | Produced by                                                  | Trigger                                   |
| --------------------------------------- | ------------------------------------------------------------ | ----------------------------------------- |
| Desktop app (macOS, Windows, Linux)     | `Release` (`release.yml`)                                    | manual dispatch                           |
| CLI tarball + standalone archives       | `Release` (attached to the GitHub Release)                   | manual dispatch                           |
| Web app (`app.linguacode.dev`)          | `Release` → `deploy-web.yml`                                 | same dispatch, after the draft is created |
| npm package `@linguacode/cli`           | `Publish CLI to npm` (`publish-cli.yml`)                     | manual dispatch after promotion           |
| Homebrew tap, website, winget manifests | `Update Homebrew tap`, `Post-release sync`, `Deploy website` | `release: published`                      |

`Deploy Update Server` is not part of a routine release. The worker behind
`updates.linguacode.dev` reads GitHub Releases at request time, so dispatch it
only when `update-server/` itself changed. Check both workers before cutting a
release with `git log <last-tag>..main -- update-server/ license-server/`.
`license-server/` has no GitHub Actions deploy workflow; when it changed,
deploy it directly with `pnpm --dir license-server run deploy` and verify
`https://licenses.linguacode.dev/health`.

## 1. Agree on the version

Ask the maintainer for the target version. Do not pick it yourself. History so
far uses a minor bump for feature releases and a patch bump for fix-only
releases; inspect both `pnpm run changelog:draft` and the full commit range
(`git log <last-tag>..main --oneline`) before proposing a bump, because
substantive user-facing changes sometimes land under `fix(...)` commits and
warrant a minor bump (`X.Y.0`). Wait for explicit maintainer confirmation of
`X.Y.Z` before opening the release prep PR.

## 2. Release prep pull request

On a branch named `chore/release-X-Y-Z`, in one commit titled
`chore(release): prepare X.Y.Z`:

1. Run `pnpm run changelog:draft` and curate `CHANGELOG.md`: move the notes
   under a dated `## [X.Y.Z] — YYYY-MM-DD` heading and leave an empty
   `## [Unreleased]` above it.
2. Raise the version to `X.Y.Z` in every file that carries it:
   `package.json`, `plugin.json`, `.claude-plugin/marketplace.json`,
   `skills/.claude-plugin/plugin.json`, `skills/lingua-verify/SKILL.md`
   (`metadata.version`), and `.design-sync/pkgroot/package.json`.
   `tests/scripts/releaseVersionContract.test.ts` and `tests/agentPlugin/`
   fail on any mismatch.
3. Regenerate the website data with `npm --prefix website run sync:content`
   (`website/` is a standalone npm package). This rewrites
   `website/src/data/changelog.json`, `website/src/data/unreleased.json`, and
   the vendored press-kit files. Leave `website/src/data/latest-release.json`
   at the last **published** tag; the post-release sync moves it.
4. Compare the post-tag commit range with `README.md`, the affected `docs/`
   guides, and the bilingual website copy, as `RELEASE.md` step 1 describes.
5. Run `pnpm run changelog:check`, `pnpm test -- --run`, and
   `pnpm run preflight`.

Open the PR, wait for CI, and merge it once the maintainer approves.

## 3. Gates on the release commit

The `Release` workflow always tags the current head of `main`. Before
dispatching, on a clean checkout of that commit:

```bash
gh run list --workflow ci.yml --branch main --limit 1   # must be success
pnpm run release:preflight -- --tag vX.Y.Z              # add --with-smoke for the offline desktop smoke
pnpm run check:cli-publish-prereqs
```

`release:preflight` runs the release-blocking gates the way CI runs them,
including the R2 web-runtime probe (`check:release-infra`). When Windows is
meant to ship signed, also run `pnpm run check:windows-signing-prereqs`. If
`.env` does not export `R2_PUBLIC_BASE`, prefix the command with
`R2_PUBLIC_BASE=https://downloads.linguacode.dev`. In a fresh worktree, install
`website/`, `license-server/`, and `update-server/` before validating
`pnpm run check:deadcode`.

## 4. Prerequisites

Every credential lives in GitHub. List the names with `gh secret list`; never
print or copy values.

| Purpose                        | Where it lives                                                  | Names                                                                                                                                              |
| ------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS signing and notarization | repository Actions secrets                                      | `APPLE_CERT_P12_BASE64`, `APPLE_CERT_PASSWORD`, `APPLE_ID`, `APPLE_ID_PASSWORD`, `APPLE_TEAM_ID`                                                   |
| Windows Authenticode           | repository Actions secrets                                      | `WIN_CERT_FILE`, `WIN_CERT_PASSWORD`                                                                                                               |
| Web deploy and web runtimes    | repository Actions secrets                                      | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_PUBLIC_BASE` |
| Homebrew tap push              | repository Actions secret                                       | `TAP_DEPLOY_KEY`                                                                                                                                   |
| npm promotion                  | protected `npm-production` environment + npm trusted publishing | no token after the bootstrap; `NPM_PUBLISH_TOKEN` only for a first-ever publish                                                                    |

A missing Apple secret produces an un-notarized build; missing Windows
secrets produce an unsigned installer that ships only as an explicitly
labeled preview. The draft notes state which signing actually ran. Setup and
rotation live in [`MACOS_SIGNING.md`](./MACOS_SIGNING.md),
[`WINDOWS_SIGNING.md`](./WINDOWS_SIGNING.md), and
[`runbooks/distribution-channels.md`](./runbooks/distribution-channels.md).

## 5. Stop for the maintainer's OK to dispatch

Dispatching `Release` is already public: it pushes the `vX.Y.Z` tag and, with
`release_web` on, deploys the web app to production at `app.linguacode.dev`
once the draft exists. Do not dispatch without an explicit yes.

## 6. Build

```bash
gh workflow run release.yml --ref main -f release_tag=vX.Y.Z
```

Dispatch inputs (`on.workflow_dispatch.inputs` in `release.yml`):

| Input                         | Default | Meaning                                                            |
| ----------------------------- | ------- | ------------------------------------------------------------------ |
| `release_tag`                 | —       | stable tag `vX.Y.Z` (required)                                     |
| `release_macos`               | `true`  | macOS arm64 + x64 dmg/zip, signed and notarized when secrets exist |
| `release_windows`             | `true`  | Windows x64 NSIS installer                                         |
| `release_linux`               | `true`  | Linux x64 AppImage                                                 |
| `release_cli`                 | `true`  | npm tarball plus Windows/Linux standalone CLI archives             |
| `release_web`                 | `true`  | web bundle to Cloudflare Pages                                     |
| `release_skip_packaged_smoke` | `false` | only while debugging the smoke harness                             |

A stable release keeps every default. The workflow creates the tag on `main`,
runs the security audit, builds each selected surface, verifies the payload
with `scripts/prepare-release-payload.mjs`, and creates a **draft** GitHub
Release whose notes come from the CHANGELOG section through
`scripts/release-notes.mjs`. Watch it with `gh run watch`.

**When a run fails.** The workflow reuses an existing tag only when it points
at the current `main` head. When nothing changed on `main`, redispatch with
the same tag; an existing draft is reused and its assets are replaced. When the
fix lands on `main` after the tag was pushed, the tag has to be deleted before
redispatching. Deleting a tag is destructive: ask the maintainer first.

## 7. Verify the draft

Work through `RELEASE.md` § Release steps 6–8 and its validation checklist:
the workflow summary, every artifact, `SHA256SUMS.txt`, and the manual
candidate installs in
[`runbooks/desktop-update-draft-validation.md`](./runbooks/desktop-update-draft-validation.md).

```bash
gh release view vX.Y.Z --json isDraft,assets --jq '.isDraft, .assets[].name'
```

Replace the `<!-- Replace with … -->` comment at the top of the draft notes
with a one-paragraph summary of the highlights, and fill the promotion
evidence record from `RELEASE.md`.

## 8. Stop for the maintainer's OK to publish

Promotion is irreversible: release immutability is enabled, so a published
tag and its assets cannot be replaced. Present the evidence and wait for an
explicit yes. Whether the maintainer promotes from the GitHub web UI or with
`gh release edit vX.Y.Z --draft=false` is their call.

## 9. Publish

Promotion fires `release: published`, which runs on its own:

- `Update Homebrew tap` renders the cask and CLI formula from `SHA256SUMS.txt`
  and pushes them to `johnny4young/homebrew-tap`.
- `Post-release sync` opens a `release-sync/vX.Y.Z` PR refreshing
  `latest-release.json`, the pinned CLI recipes, and the Homebrew and winget
  manifests under `packaging/`. When repository Actions settings prevent
  `GITHUB_TOKEN` from opening PRs, the job still pushes `release-sync/vX.Y.Z`
  and prints a compare link; open the PR manually with
  `gh pr create --base main --head release-sync/vX.Y.Z`.
- `Deploy website` redeploys `linguacode.dev`. Its recipe check fails until
  the sync PR lands; that failure is expected.

Then publish the CLI to npm:

```bash
gh workflow run publish-cli.yml --ref main \
  -f release_tag=vX.Y.Z \
  -f confirm=@linguacode/cli@X.Y.Z
```

1. The unprivileged `verify-cli` job checks the release-owned tarball against
   the release attestation and `SHA256SUMS.txt`.
2. The `publish-cli` job waits for approval of the `npm-production`
   environment. The maintainer approves it.
3. The job stages the version with `npm stage publish`. The maintainer
   approves the staged version on npm with 2FA.
4. Rerun the workflow with the same inputs. It detects the public version,
   skips the mutation, and runs the clean-install smoke. The rerun still
   pauses at the protected `npm-production` environment gate, so the maintainer
   must approve it once more before `Smoke exact public package` executes.

After the npm package is public, merge the `release-sync/vX.Y.Z` PR; its push
to `main` redeploys the website with the new snapshot.

## 10. Verify live

```bash
gh release view --json tagName,isDraft,isPrerelease,url   # newest public release
curl -s https://updates.linguacode.dev/web/version        # web update banner source
pnpm run distribution:status                              # public release, registry, tap, and manifest evidence
```

Run the previous-to-current updater smoke on every published desktop platform
(post-publish section of the draft-validation runbook), and confirm the
website release page links every published asset. Announce only after that
smoke passes.

## 11. Symbols

There is no symbol archive step. Production bundles are built without source
maps (`vite.main.config.mts`) and the release keeps no separate debug-symbol
artifact. Whether crash reports need one: ask the maintainer.

## 12. Cleanup

- The repository deletes merged branches; confirm `release-sync/vX.Y.Z` and
  `chore/release-X-Y-Z` are gone.
- Remove local release worktrees and build outputs such as `out-builder/`.
- Leave the published tag and every workflow run in place as evidence.

## Rollback

Before promotion, keep the draft and rerun the failing platform. After
promotion, fix forward with a higher patch version, following `RELEASE.md`
§ Rollback plan and [`runbooks/update-rollback.md`](./runbooks/update-rollback.md).
A published npm version cannot be republished under the same number either.
