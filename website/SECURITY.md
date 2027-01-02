# Security Policy

Lingua's desktop app, web app, marketing site, update service, and supporting
release automation live together in this repository.

## Supported Versions

Security fixes are accepted against the `main` branch and the current production
deployment at https://linguacode.dev. For the full 5-year minimum support period,
tier upgrade conditions, and EU CRA regulatory reporting process, see the
repository root [`SECURITY.md`](../SECURITY.md).

## Reporting a Vulnerability

Please do not publish exploit details, secrets, customer data, or bypass steps in
a public issue.

Preferred private reporting paths (also published at
`https://linguacode.dev/.well-known/security.txt`):

1. **GitHub Private Vulnerability Reporting** — use the repository's
   **Security → Advisories → Report a vulnerability** form when enabled.
2. **Direct email (independent of GitHub)** — send details to
   `security@linguacode.dev`. Initial acknowledgment target is within 2 business
   days (within 24 hours if active exploitation is reported).

Include:

- Affected URL, route, or file.
- Clear reproduction steps.
- The practical impact.
- Any safe proof of concept that does not expose real secrets or customer data.

## High-Risk Areas

Review these areas carefully:

- Cloudflare Pages headers, especially CSP and cache behavior.
- Release/download links and SHA256SUMS references.
- Polar checkout URL handling.
- Cloudflare Web Analytics configuration.
- Content synchronized from the repository root into the static website.
- Build scripts that generate public artifacts such as the press kit ZIP.
- Dependency updates that affect Astro, Vite, Tailwind, Markdown rendering, or
  static HTML output.

## Secret Handling

Never commit:

- GitHub, Cloudflare, Polar, Resend, or analytics tokens.
- Personal access tokens or deployment credentials.
- Webhook secrets.
- Real customer license tokens.
- Code-signing certificates, notarization credentials, or private keys.

If a secret is exposed, revoke or rotate it before opening a cleanup PR. Removing
the file from the latest commit is not enough once the value has entered Git
history.
