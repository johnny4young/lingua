<!--
Thanks for contributing to Lingua. By submitting this PR you agree to the
contribution grant in CONTRIBUTING.md. Keep PRs focused.
-->

## Summary

<!-- What does this change and why? Link any related issue. -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor / internal
- [ ] Docs
- [ ] Build / CI / tooling

## How was this tested?

<!-- Manual steps, Before/After screenshots for UI changes, and which surfaces (desktop OS / web). -->

## Checklist

- [ ] `pnpm test -- --run` passes
- [ ] `pnpm run preflight` passes (add `--full` if the web bundle can change)
- [ ] `CHANGELOG.md` entry added for the next version (or `Changelog: none` in the commit body for `feat`/`fix`/`perf` commits)
- [ ] English and neutral Latin American Spanish (`tuteo`) strings updated in lockstep (`pnpm run check:i18n`) if copy changed
- [ ] User-facing changes were verified in a running build (web or desktop)
- [ ] Docs updated if shortcuts, execution, or workflow behavior changed
