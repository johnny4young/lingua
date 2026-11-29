# Lingua marketing site (`website/`)

[![License: source-available](https://img.shields.io/badge/license-source--available-informational)](LICENSE)
[![Deployed on Cloudflare Pages](https://img.shields.io/badge/deploy-Cloudflare%20Pages-f38020)](https://linguacode.dev)

The marketing site for Lingua at [linguacode.dev](https://linguacode.dev). Built with Astro + Tailwind v4, deployed to Cloudflare Pages.

This is a **standalone package inside the main [`lingua`](../) repo** — it has its own `package.json` / `package-lock.json` and is installed on its own (npm, not the repo's pnpm). Content (changelog, roadmap, press-kit, SEO pages) is vendored locally from the repo root by `scripts/sync-from-main.mjs` — no cross-repo sync. Deploys run from the root workflow [`.github/workflows/deploy-website.yml`](../.github/workflows/deploy-website.yml).

The desktop/web app lives at [app.linguacode.dev](https://app.linguacode.dev) and is built from the repo root, not from here.

## CLI documentation

The bilingual `/cli` and `/es/cli` sections live in `src/content/cli/`. Their
command vocabulary is generated from `../src/cli/helpCatalog.ts` so terminal
help and public reference cannot drift silently.

```bash
npm run sync:cli-reference   # refresh src/data/cli-reference.json
npm run check:cli-reference  # read-only drift gate used by npm run check
```

Add every guide in both locales with the same slug. The CLI layout provides
grouped navigation, local search, an on-page outline, and code-copy controls;
do not add a third-party search or analytics dependency for documentation.

## Release metadata

The downloads page prefers the public GitHub Releases API. A validated copy of
the latest stable metadata lives in `src/data/latest-release.json` so a DNS,
rate-limit, or GitHub server incident does not block an otherwise valid static
build. The repository may contain the next release candidate while this file
still describes the previous public release; the downloads page and published
changelog remain pinned to that real public version until promotion. It is not
a permissive cache: the build rejects a release newer than the checked-out
source, draft or prerelease tags, foreign download hosts, unsafe or duplicate
asset names, and a release without macOS arm64/x64, Windows x64, Linux x64, and
`SHA256SUMS.txt`.

```bash
npm run sync:release              # refresh after publishing a stable release
npm run check:release-snapshot    # validate without network access
npm run sync:release -- --require-current  # release event: require an exact version
```

The Cloudflare Pages workflow tries the refresh first, then uses the committed
snapshot only if the offline validation still proves that it is not newer than
the repository candidate. A `release: published` event adds
`--require-current`, so the site cannot deploy a newly announced release while
still advertising the previous version.

## Audience and constraints

This site targets senior developers. Three rules govern every change:

1. **No unverified claims.** Every sentence must map to shipped behavior.
2. **No third-party JS analytics.** Cloudflare's first-party Web Analytics is the only allowance.
3. **No fonts from CDN.** Fraunces and Recursive are self-hosted from `src/assets/fonts/` (OFL-1.1, licence texts beside the files).

## License and contributions

This repo is public, but the source is **source-available** under [`LICENSE`](LICENSE), not open source. Public issues and PRs are welcome.

- Contribution workflow and local setup: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Vulnerability reporting and secret-handling policy: [`SECURITY.md`](SECURITY.md)

Do not commit secrets, real license tokens, private app data, or unverified product claims.
