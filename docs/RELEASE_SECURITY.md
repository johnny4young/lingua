# Release Security Checklist

Use this checklist before promoting any public Lingua release from draft to
published. It complements `RELEASE.md`; it does not replace the operational
release checklist.

## Electron And Preload

- Confirm Electron security settings still disable unsafe navigation and
  untrusted window creation.
- Confirm preload exposes only typed, intentional bridge methods.
- Review any new `window.lingua` API for least privilege and input validation.

## IPC And Filesystem

- Confirm filesystem IPC uses `rootId` plus `relativePath`, never raw renderer
  absolute paths.
- Confirm protected paths and symlink containment are covered by tests.
- Confirm watcher ids are opaque and do not expose local filesystem paths.
- Confirm the `sql-db:*` channels validate every argument in main, that the
  `secrets:*` channels still refuse `db.` ids, that database passwords never
  reach the renderer, `sql-connections.json`, logs or capsules, and that SQLite
  files in protected folders are refused, symlinks included
  (`tests/ipc/secrets.test.ts`, `tests/ipc/sqlDb.test.ts`,
  `tests/main/sqlDbService.test.ts`).
- Confirm SSH passwords and key passphrases (`db.<id>.ssh`) never reach the
  renderer, private key contents go only to the SQL host, the `~/.ssh`
  exception covers only tunnel keys the user picked, the ssh config names or
  a saved connection holds, a host key of another type than a known one is
  refused, `sql-db:trust-host-key` trusts only the key a hop presented in its
  last failed sign-in, and a tunnel opens no local port (`tests/main/sqlSsh/sshTrust.test.ts`,
  `tests/main/sqlSsh/sshTargets.test.ts`, `tests/main/sqlHost/tunnel.test.ts`).
- Confirm connection imports read only the picked file and the one beside it
  (in app-data folders only the clients' own files), drop every password (URLs
  and JDBC properties included), stay linear on hostile files, never open
  DBeaver's credentials file, read `.env` only through a project capability,
  allow an imported `~/.ssh` key only for the exact tunnel saved, and that the
  export holds no secret, is written 0600 and refuses symlinks and protected
  folders
  (`tests/main/sqlImport/`, `tests/ipc/sqlDb.test.ts`).
- Confirm SQL Server and ClickHouse names stay names (bracket and backslash
  quoting, catalog names as parameters), that a SQL Server batch counts as a
  read only when `isSqlServerReadBatch` proves it is one query (anything else
  needs the typed name on read-only, production and Confirm every write
  connections), that ClickHouse's `readonly = 2` cannot be lifted from the
  statement, that a MySQL or ClickHouse certificate is checked against an
  IP-literal host itself, directly and through a tunnel, that `verify-ca` without a CA file and half a client
  certificate are refused before any connection, that
  `prefer` falls back to plain text only when the server says it cannot do
  TLS (`tests/integration/sqlHostServerEngines.test.ts`,
  `tests/main/sqlHost/driver.test.ts`, `tests/main/sqlHost/clickhouseTls.test.ts`,
  `tests/main/sqlTlsSettings.test.ts`, `tests/shared/sqlStatements.test.ts`, `tests/main/sqlDbService.test.ts`,
  `tests/shared/sqlDialect.test.ts`). By
  hand: a packaged build connects to each engine, since Electron's BoringSSL
  words TLS errors differently from Node's OpenSSL.
- Confirm the HTTP engines (Turso, Neon, D1) send a token or password only
  to the host main resolved and pinned (Neon only under `neon.tech`, D1 only
  `api.cloudflare.com`), refuse a request to another origin and an unverified
  certificate, never put a token in the URL field, the catalog or a capsule,
  enforce read-only on the server for Turso and Neon and by proven reads for
  D1, and that the web bridge keeps tokens in tab memory only, sends no cookies
  or referrer, follows no redirect and opens only HTTPS
  (`tests/shared/sqlHttp.test.ts`, `tests/main/sqlHost/httpEngines.test.ts`,
  `tests/renderer/runtime/sqlWebDb.test.ts`, `tests/shared/sqlRunGuard.test.ts`,
  `tests/integration/sqlHttpEngines.test.ts`).
- Confirm staged row edits reach main as a change set, not SQL; that main
  refuses read-only and production connections and an unconfirmed commit with
  Confirm every write, checks every key and column against its own read of the
  table, binds every value, and that one statement touching any number of rows
  but one rolls back the whole transaction (`tests/main/sqlDbService.test.ts`,
  `tests/ipc/sqlDb.test.ts`, `tests/main/sqlHost/host.test.ts`,
  `tests/shared/sqlRowEdits.test.ts`).

## Runners

- Confirm JavaScript, TypeScript, Python, Go, and Rust stop/timeout behavior is
  covered.
- Confirm native Go/Rust detection and execution use the filtered environment.
- Confirm runner output caps, truncation, and locale markers still work.

## Updates And Release Artifacts

- Confirm release workflow audit gates passed.
- For a web promotion, confirm the public Ruby and DuckDB WASM responses passed
  the post-upload status, CORS, MIME, and streamed SHA-256 comparison against
  the local build inputs; a local fixture pass is not production-bucket evidence.
- Confirm packaged smoke passed offline against the produced app.
- Confirm `SHA256SUMS.txt` exists and was verified.
- Confirm GitHub Release `latest*.yml` manifests reference only attached
  installers and blockmaps.
- Confirm the draft candidate passed
  `docs/runbooks/desktop-update-draft-validation.md`, then run the real updater
  smoke immediately after promotion.

## Signature chain

This section traces the desktop update signature chain end to end —
**manifest → installer → on-disk binary** — and records which release-time
gate enforces each link. Setup for the credentials referenced here lives in
[`MACOS_SIGNING.md`](./MACOS_SIGNING.md) and
[`WINDOWS_SIGNING.md`](./WINDOWS_SIGNING.md).

### macOS (electron-updater / Developer ID + notarization)

1. **Manifest** — `electron-updater` fetches `latest-mac.yml` directly from the
   public GitHub Release. The manifest lists arm64 and x64 zip assets with
   SHA-512 digests; the updater selects the host-native architecture.
2. **Installer / ZIP** — electron-builder produces per-architecture dmg + zip
   outputs, signs the app with the Developer ID Application identity, submits
   it to Apple `notarytool`, and staples the notarization ticket.
3. **On-disk binary** — the update path preserves the signed application
   bundle, while macOS Gatekeeper validates its Developer ID signature and
   stapled notarization ticket before first launch.

Release-time gates verify both architecture outputs, every zip referenced by
`latest-mac.yml`, and a packaged offline smoke. The smoke resolves the app for
the runner architecture and fails rather than silently validating an Intel app
under Rosetta. Signing/notarization is enabled when Apple credentials exist;
an ad-hoc build is validation-only and must not be represented as notarized.

### Windows (NSIS / Authenticode + latest.yml integrity)

1. **Manifest** — `electron-updater` fetches `latest.yml` directly from the
   public GitHub Release. Each native `x64` and `arm64` build leg stages its
   per-arch metadata, and the publish job merges both into one canonical
   `latest.yml` (`x64` first with top-level `path`/`sha512` preserved for older
   `x64` clients) carrying each installer's URL, SHA-512, size, and blockmap
   size; the updater selects the host-native architecture.
2. **Installer** — native `windows-latest` (`x64`) and `windows-11-arm`
   (`arm64`) runners produce separate per-arch NSIS `.exe` installers and
   differential `.blockmap` files without a universal wrapper.
3. **Packaged structure & PE verification** — `afterPack` and the release gate
   verify PE COFF machine headers (`x64` / `arm64`) for `lingua.exe`,
   `duckdb.node`, `duckdb.dll`, `rg.exe`, and `node-pty` addons/ConPTY helpers,
   alongside `app.asar`, the embedded GitHub updater provider, and a packaged
   offline desktop smoke on each native runner before upload.
4. **Authenticode** — when `WIN_CERT_FILE` and `WIN_CERT_PASSWORD` exist,
   `Get-AuthenticodeSignature` must report `Valid`. Without them the workflow
   emits an explicit unsigned-preview warning; SmartScreen trust is not claimed.

### Linux (AppImage)

Linux publishes an AppImage plus `latest-linux.yml`. Integrity is provided by
the manifest SHA-512 and release `SHA256SUMS.txt`; Authenticode and Apple
notarization do not apply.
The Linux build job validates the current AppImage's executable/type-2 header,
version, `files[]` reference, size, and SHA-512 before upload. This is an
artifact gate, not evidence of launch, installation, or updater behavior on a
clean Linux host.

### Decision: manifest-signing layer (Ed25519 over the feed JSON)

**Deferred.** The user-protecting integrity checks currently sit below the feed
JSON rather than inside it: electron-updater validates the SHA-512 metadata,
macOS applies Developer ID/Gatekeeper checks, and signed Windows releases carry
Authenticode. GitHub serves the manifest and installer over HTTPS.
An Ed25519 signature over the manifest would add defense-in-depth against a
compromised feed _origin_ or GitHub release publication path, but it is not the
next shipping blocker while platform signing, checksums, and draft-first
publication gates are enforced.

Revisit this decision when **any** of the following becomes true:

- Update binaries are served from a non-GitHub origin that does not carry
  per-asset code signatures / notarization (e.g. a self-hosted byte mirror).
- A target platform lacks an OS signature or equivalent verified installer boundary.
- The feed starts returning anything the client acts on **without** an
  OS-level signature check (e.g. auto-applied config rather than a signed
  binary).

## Licensing

- Confirm license tokens are never logged in URLs.
- Confirm activation/status/remove-device paths preserve device caps and tagged
  errors.
- Confirm private license-signing keys exist only in secret stores.
- Confirm the `Assert license-key rotation policy` gate passed (it runs in
  `release.yml` `security-audit`, `deploy-web.yml`, and CI).

### License-signing key rotation

The app and `license-server` read `LINGUA_LICENSE_PUBLIC_KEY_JWK` as an ordered
Ed25519 verification keyring. A single JWK remains backward-compatible; during
rotation the value is an array whose first entry is `active` and whose remaining
entries are verification-only `pending` or `retiring` keys. `.env` and
`.env.production` must resolve to the same ordered thumbprints. The Settings
fingerprint shows the first/primary key.

`src/shared/licensePublicKeyring.ts` is the dependency-free parser used by both
the app verifier and the license Worker. It validates only the public JWK list:
the Worker still owns issuance and online row/device authority, while the app
still owns offline signature, grace, and included-update decisions. Keep those
verifiers separate when changing token or entitlement policy.

The Worker keeps two private-key slots. `LINGUA_LICENSE_PRIVATE_KEY_JWK` is the
existing `current` slot; `LINGUA_LICENSE_NEXT_PRIVATE_KEY_JWK` is prepared before
rollout. The non-secret `LINGUA_LICENSE_SIGNING_KEY_SLOT` Wrangler var selects
which slot signs new tokens. Never switch the selector until compatible web and
desktop builds accept both public keys.

Public JWKs are stripped to RFC 8037 §2 fields, so they carry no `kid` or issue
date. Rotation metadata lives in
[`security/license-key-registry.json`](./security/license-key-registry.json),
keyed by RFC 7638 thumbprint. Entry states are:

- `active` — first key in the embedded keyring; exactly one.
- `pending` — prepared verification key; its private slot must not sign yet.
- `retiring` — previous signer accepted only during the migration window.
- `retired` — audit trail only; must not remain in a shipped keyring.

**Policy.** The active key rotates at most every `rotationSlaDays` (90). The
guard (`scripts/assert-license-key-rotation.mjs`, alias
`pnpm run check:license-rotation`) fails release, web deploy, and CI on stale,
undocumented, drifted, duplicate, private, oversized, or invalid-status
keyrings. It warns during the final `warnWindowDays` (14).

**Where to read the fingerprint.** The guard prints the active thumbprint; the
running app shows it under **Settings → Account → License → Signing key fingerprint**.
`pnpm run dev:web:pro` / `dev:desktop:pro` print the session key fingerprint in
their launch banner. The production app and guard must match the registry's
`active` entry.

**Rotation procedure (prepare → overlap → promote → retire).** Never overwrite
the active Worker private secret before the overlap release. A direct swap
strands outstanding licenses because old clients and old tokens trust only the
previous key.

1. Inventory production with aggregate-only D1 queries. If any usable licenses
   exist, use every overlap phase below; never assume tokens can be re-issued
   silently.
2. Mint a fresh production keypair with `node scripts/mint-dev-license.mjs`
   (see its doc-comment; use `jq -r`, never `-c`). Upload only the private JWK
   to `LINGUA_LICENSE_NEXT_PRIVATE_KEY_JWK`, then delete the local private file.
3. Append the new public JWK after the active JWK in both `.env` and
   `.env.production`; add its registry row as `pending`. Keep
   `LINGUA_LICENSE_SIGNING_KEY_SLOT = "current"`.
4. Merge and deploy the keyring-aware Worker. Update its
   `LINGUA_LICENSE_PUBLIC_KEY_JWK` secret to the same ordered array. Confirm old
   tokens still pass `/licenses/status`; the Worker must still sign with
   `current`.
5. Deploy web and publish desktop builds containing both verification keys.
   Exercise an old production token on both surfaces. Prove both keyring
   positions with throwaway keys in staging/CI; do not expose or download the
   prepared production private key merely to create a smoke token.
6. Promote in one controlled window:
   - reorder the committed/public-secret keyring to `[new, old]`;
   - mark the new registry entry `active` and the old one `retiring`;
   - change `LINGUA_LICENSE_SIGNING_KEY_SLOT` to `next` and deploy the Worker;
   - run `pnpm run check:license-rotation` and rebuild web/desktop so Settings
     exposes the new active fingerprint.
7. On `/licenses/status`, the Worker detects a token verified by a non-primary
   key, re-signs its canonical D1 row with the selected active private key, and
   returns `refreshedToken`. Compatible clients adopt it; older clients keep
   their still-valid old token until they update.
8. Keep the old public key `retiring` for the announced compatibility window.
   Confirm active-device migration and contact offline/lifetime customers before
   removing it. Old builds can keep using existing old-key tokens during this
   window, but cannot accept newly issued new-key tokens, so publish a minimum
   compatible version before promotion. Then mark the old key `retired` with
   `retiredAt`; never delete registry rows.

## Telemetry And Crash Reporting

- Confirm telemetry and crash reporting are opt-in and kill-switchable.
- Confirm payload redaction excludes code, file paths, env values, license
  tokens, and arbitrary exception payloads.

## Dependencies And Notices

- Confirm `pnpm run check:licenses` passes.
- Confirm `pnpm run compliance:release` generated `lingua-sbom.cyclonedx.json`
  and `THIRD_PARTY_LICENSE_REPORT.md`.
- Confirm `THIRD_PARTY_NOTICES.md` and
  `docs/THIRD_PARTY_LICENSE_REPORT.md` are current.
- Confirm public builds do not introduce AGPL/commercial runtime dependencies
  without an explicit license decision.
- Confirm no disallowed runtime license ships in packaged artifacts.
- Confirm the `pnpm run check:prod-audit` gate passed (it runs in CI on every
  PR and in `release.yml` security-audit).

### Production dependency audit gate

`pnpm run check:prod-audit` (`scripts/assert-prod-audit.mjs` over the pure
`scripts/lib/prodAudit.mjs`) runs `pnpm audit --prod --json`, applies a
severity threshold (default `high`), and **fails closed** — a `high` or
`critical` advisory in the production dependency graph, an unparseable audit
payload, or a `pnpm audit` that could not run all exit non-zero. It is wired
into `ci.yml` (PR gate) and `release.yml` (security-audit job), so a prod
advisory is caught before merge, not only at release time. Both workflows also
run blocking production audits against the independent
`license-server/pnpm-lock.yaml`, `update-server/pnpm-lock.yaml`, and
`website/package-lock.json` graphs; a clean root lockfile cannot mask a Worker
or website advisory.

No lockfile lists pnpm itself, so the same command also asks npm's advisory
endpoint about the `packageManager` version pinned in the root, `license-server/`
and `update-server/`. A `high` or `critical` advisory, a pin that is not an exact
version, or an answer it cannot read fails the gate. Release runners install that
pin, so raise all three together.

The website graph runs through `pnpm run check:website-audit`
(`scripts/assert-website-audit.mjs`), which fails on any `high` or `critical`
production advisory except the entries in `scripts/website-audit-exceptions.json`.
An entry names one GHSA id and one package, records in a non-empty `reason`
why it cannot reach visitors, and carries a `reviewed` date (today or earlier)
and an `expires` date at most 90 days after that review (both inclusive UTC
days). Entries that break any of these rules fail the gate, so no exception can
be parked indefinitely. After the expiry date, the gate fails again until
someone re-reviews the entry. An active entry that no longer matches any
advisory prints a removal warning without failing. Add an entry only when no
patched release exists: once `npm audit` reports a fix that needs no
semver-major bump, the entry stops excusing the advisory and the gate fails
until the fix lands and the entry is removed. The list is currently empty; the
first entry (`GHSA-ch52-4w7c-c8xp` in `http-cache-semantics`) was retired when
4.3.0 shipped the patch. CI and release run all three independent
audits before failing, so a red Worker audit cannot hide a red website audit.
The gate rejects malformed
vulnerability/advisory entries, missing dependency references, registry error
payloads, and unsuccessful audit-process exits rather than treating a partial
graph as reviewed. Exception expiry uses a real UTC calendar date and includes
the entire named day. Expired entries must be removed or re-reviewed even when
the corresponding advisory is no longer present.

When a supported patch exists, update the affected independent lockfile rather
than broadening the exception list. For example,
[GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)
affects `source-map-js` versions >=1.0.0,<1.2.2, and the website resolves the supported
1.2.2 patch within its existing transitive ranges. Regenerate with the website's
npm workflow, review the resolution/integrity diff, preserve native platform
selectors, and qualify a frozen install, build and the unchanged audit gate.
The same package reaches the root, `license-server`, and `update-server`
build tooling through `postcss`, so each of those `pnpm-workspace.yaml` files
carries its own `source-map-js` override (a root override never reaches an
independent lockfile). `tests/build/websiteSourceMapResolution.test.ts` keeps
the website and all three pnpm lockfiles at or above the patched minimum; the
advisory stays unexcused.

**Prod-vs-full split — deliberate, do not "fix".** Only the PRODUCTION graph
and the BUNDLED graph (see the next section) are blocking. The dev-inclusive full audit (`pnpm audit --audit-level high`)
stays advisory (`continue-on-error: true`): any `high`/`critical` finding it
reports sits on a dev-only tooling path (for example Wrangler/Miniflare's
`sharp`). Electron Forge and its legacy `tar` 6 graph were removed, so the root
lockfile resolves only `tar` 7. A dev-only advisory should not be forced across
its parent toolchain without cross-platform validation, because these paths do
not ship in the packaged artifact. Re-check them on Wrangler upgrades. Making
the full audit blocking would
red-CI the repo on dev-tooling advisories that pose no user risk. Keep the
split.

### Bundled dependency audit gate

`pnpm run check:bundled-audit` (`scripts/assert-bundled-audit.mjs` over the
pure `scripts/lib/bundledAudit.mjs`) closes a hole the production gate above
cannot see, and is wired as a blocking step into both `ci.yml` and
`release.yml`.

**The hole.** `pnpm audit --prod` inspects package.json `dependencies` — eleven
packages in this repository, including the database drivers `pg`, `pg-cursor`,
`mysql2`, `tedious` and `@clickhouse/client` and the SSH client `ssh2`, which stay external to the SQL host bundle and load from
`node_modules` in the packaged app. But Vite *bundles* the main and preload graphs, so
any package imported by `src/main/**` is inlined into `.vite/build/main.js` and
ships to users regardless of how it is declared. Two such packages are
devDependencies today:

| Package | Import site | What it handles |
| --- | --- | --- |
| `undici` | `src/node/httpProxy.ts` | the SSRF-guarded HTTP proxy (desktop main and `lingua-cli`) |
| `ws` | `src/main/httpWebSocket.ts` | the live WebSocket transport |

Both parse untrusted remote input inside the Node-privileged main process, and
both were invisible to the blocking gate. `undici` shipped on 7.28.0 against an
advisory requiring `>= 7.29.0` while `check:prod-audit` reported
`0 advisories at or above high`.

**Why not just move them to `dependencies`.** electron-builder would then also
ship them as unpacked `node_modules` beside the copy Vite already inlined. The
bundler's view is the honest one, so the gate reads it directly instead of
bending the manifest to satisfy a tool.

**How it decides.** The gate scans `src/main/**`, `src/preload/**`, `src/node/**`, and `src/cli/**` for
runtime imports, drops Node builtins and anything the *real, evaluated* Vite
config declares in `rollupOptions.external` (and keeps `externals: []` for the CLI/Node surfaces), then takes the transitive closure
over each package's `dependencies` plus its non-optional `peerDependencies`
(that last part is how `hono` is reached, through `@hono/node-server`). It
judges the FULL `pnpm audit --json` payload restricted to that closure.

**SBOM and license coverage.** `check:licenses` and `sbom:release` share the
production-license inventory plus `PACKAGED_EXTERNAL_RUNTIME_COMPONENTS` in
`scripts/check-third-party-licenses.mjs`. Register copied runtime artifacts and
inlined packages there, including transitive packages not already covered by
production entries. Keep the installed `packageJsonPath` separate from the
shipped `artifactPath`: a missing manifest must name the actual metadata path,
not a path inside a bundle file.

`tests/scripts/releaseCompliance.test.ts` compares the entire scanned closure
against that union, then verifies names, versions, licenses, deterministic
output, and the committed report against freshly generated artifacts. After
changing an entry or its installed version, run `pnpm run license:report` and
`pnpm run sbom:release`. This is main/preload package-name coverage using the
audit scanner, not a version-resolved bundler metafile or a renderer inventory;
it does not certify every byte of the release.

**Scope — main and preload only.** Those run with full OS privileges outside
the browser sandbox, which is what makes a shipped advisory there materially
different from one in the renderer graph. Keeping the renderer out is also what
lets the documented dev-tooling exceptions below stay advisory instead of
red-CI-ing the repository.

**Fail-closed, including on an empty scan.** A scan that resolves zero packages
exits non-zero: an empty closure means the scanner broke, not that the bundle
is clean. `tests/scripts/bundledAudit.test.ts` proves the acceptance criterion
with fixture payloads and asserts the real repository scan still covers
`undici` and `ws`, and `tests/docs/ciWorkflow.test.ts` fails if the CI step is
removed or made non-blocking.

**Bypass procedure (vendored exception).** If a production `high` advisory has
no available fix and the risk is assessed acceptable for a release:

1. Document the advisory id, the affected package + path (`pnpm why <pkg>`),
   the risk assessment, and the planned remediation date in the PR
   description.
2. If a patched version exists, update `overrides` in `pnpm-workspace.yaml`
   (the pnpm source of truth) and the corresponding npm `overrides` mirror in
   `package.json`. Keep direct dependency specs aligned with their npm
   overrides. Prefer a compatible caret range with a patched lower bound;
   `yauzl` deliberately stays on `~3.3.1` so patches can advance while a minor
   change requires separate packaging validation. Regenerate the lockfile and
   inspect the actual version delta: ranges permit later refreshes but do not
   update a frozen lockfile automatically. Preserve pnpm's release-age guard
   and narrow, reviewed exceptions. Independent website and Worker lockfiles
   require their own package-manager updates. Re-run `check:prod-audit` and
   `check:bundled-audit` plus the affected independent audits to confirm green.
3. If no patched version exists, raise the gate threshold for that single run
   only via `node scripts/assert-prod-audit.mjs --level critical` in a
   dedicated commit whose message records the vendored exception, and open a
   tracking entry in the maintenance notes. Never weaken the default `high`
   threshold in CI without that paper trail. `critical` production advisories
   remain release-blocking under this procedure; they need a patched dependency
   or a separate maintainer-approved incident exception.

## Public Documentation Claims

- Confirm README, LICENSE, SECURITY, PRIVACY, press-kit, and release notes all
  describe the same source-available commercial posture.
- Confirm no Markdown file contains machine-local absolute links.
- Confirm no doc claims a checkout, download, plugin ecosystem, or hosted
  feature that is not live.
