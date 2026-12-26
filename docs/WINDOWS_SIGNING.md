# Windows distribution and signing

Lingua packages Windows x64 and arm64 with electron-builder as one-click,
per-user NSIS installers. The Release workflow builds each `.exe` natively on
`windows-latest` (`x64`) and `windows-11-arm` (`arm64`), validates the unpacked
application, native binaries, and updater metadata, runs the packaged smoke on
both runners, merges both legs into a single `latest.yml`, and builds the
native Lingua CLI before uploading both surfaces to GitHub Releases.

## Current support level

- `electron-builder.yml` target: `nsis` (`x64` and `arm64`, `buildUniversalInstaller: false`).
- Installers: `Lingua-<version>-win-x64.exe` and `Lingua-<version>-win-arm64.exe` plus per-arch blockmaps.
- Auto-update: `electron-updater` reads `latest.yml` and the installer from the
  public `johnny4young/lingua` GitHub Release.
- Unsigned installers are allowed as an explicitly labeled preview while no
  certificate is configured. Windows SmartScreen may warn users.
- When signing secrets are configured, an invalid signature fails the release.
- The same credential signs the standalone `lingua.exe` after Node's SEA blob
  is injected. Signing before injection would invalidate the signature.

This provisional path provides an installable Windows build without representing
an unsigned preview as fully trusted distribution.

## Packaging validation

`scripts/validate-windows-package.mjs` checks before upload:

- exactly one top-level NSIS `.exe` matching `--arch <x64|arm64>`;
- matching `.exe.blockmap`;
- `latest.yml` references that installer;
- `win-unpacked/lingua.exe` (`x64`) or `win-arm64-unpacked/lingua.exe` (`arm64`)
  with a matching PE machine header, plus `resources/app.asar`;
- `resources/app-update.yml` targets the GitHub provider at
  `johnny4young/lingua`.

`pnpm run package:cli -- --binary-only --expect-target windows-x64` separately
builds and smokes the standalone CLI. The workflow then requires
`Get-AuthenticodeSignature` to report the same configured/valid state for both
the NSIS installers and `out-cli/.staging/windows-x64/release/lingua.exe`.

Run it on Windows after packaging:

```powershell
pnpm run make:desktop:win -- --arch x64
node scripts/validate-windows-package.mjs --root out-builder --arch x64
```

On an ARM64 Windows host, pass `--arch arm64` (or omit `--arch` on
`make:desktop:win` to target the host architecture).

## Optional Authenticode signing

The workflow recognizes:

| Secret              | Purpose                         |
| ------------------- | ------------------------------- |
| `WIN_CERT_FILE`     | Base64-encoded PFX certificate. |
| `WIN_CERT_PASSWORD` | PFX password.                   |

Before adding or rotating either secret, run the authenticated read-only
preflight:

```bash
pnpm run check:windows-signing-prereqs
pnpm run check:windows-signing-prereqs -- --format json --output output/windows-signing-prereqs.json
```

It asks GitHub only for repository secret **names**, never values. Neither a
name nor a successfully decoded PFX proves public trust: review the certificate
identity, expiry, and Windows chain separately, then require the installer and
standalone CLI verification lines from a draft release.

When both exist, electron-builder signs the installer and the workflow requires:

```powershell
Get-AuthenticodeSignature .\out-builder\Lingua-*-win-*.exe
```

to report `Status: Valid`. If signing was configured but the result is anything
else, the job fails. Never commit the PFX, its base64 encoding, or password.

Configure both secrets from the CLI without putting the password on a command
line:

```bash
base64 -i /secure/path/lingua-code-signing.pfx | gh secret set WIN_CERT_FILE
gh secret set WIN_CERT_PASSWORD
```

The second command prompts securely. After configuration, dispatch a draft
release and confirm the summary lines before publishing:

```text
Windows installer (x64): Authenticode signature valid
Windows installer (arm64): Authenticode signature valid
Windows CLI: Authenticode signature valid
```

Certificates that cannot be exported from hardware/HSM providers need a future
provider-specific signing hook; do not copy those private keys into repository
secrets.

Azure Artifact Signing is not a universal fallback: Public Trust eligibility
depends on the publisher's region and identity type. Verify eligibility before
designing around it. An exportable CA-issued PFX works with the current pipeline;
an HSM/cloud provider should use a provider-specific SignTool hook rather than
exporting private key material.

## Promotion policy

- An unsigned `.exe` can be published as preview-quality Windows support when
  the workflow summary says `unsigned preview build`.
- A release must not claim Authenticode trust unless the workflow reports a
  valid signature.
- Before broader Windows promotion, test install, launch, update, uninstall,
  and SmartScreen behavior on a clean Windows 11 VM.

## Rotation or compromise

If signing material is exposed, revoke it with the provider, replace the GitHub
secrets, rebuild the installer, and verify the new Authenticode chain before
publishing another Windows artifact.
