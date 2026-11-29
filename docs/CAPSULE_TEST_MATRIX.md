# Run Capsule test matrix

> **Status:** Live since `2026-05-21`.
>
> Reference for downstream integrations that consume the
> `tests/shared/runCapsule.fixtures.ts` catalog and the
> `tests/shared/runCapsule.test.ts` cross-cut assertions.

## Why this doc exists

`RunCapsuleV1` is the universal wire format every downstream
integration serialises through. Each downstream consumer adds at
least one new consumer (URL fragment, CLI replay, AI prompt preview,
HTTP response, pipeline step, lesson assertion). Re-inventing a
fixture catalog per integration would cause silent drift between consumer
expectations and capsule reality.

`CapsuleWorkspaceV1` is an additive sharing wrapper, not a new Run Capsule
version. Its path, file-count, per-file, aggregate, artifact-size, secret
finding, nested-capsule, renderer-decoder, and read-only viewer contracts are
covered by `tests/shared/capsuleWorkspace.test.ts` and the focused renderer
tests. See [`CAPSULE_WORKSPACES.md`](./CAPSULE_WORKSPACES.md).

This doc pins:

1. The **dimensions** the capsule contract must hold across every
   consumer.
2. The **fixture catalog** in `tests/shared/runCapsule.fixtures.ts`
   that exercises those dimensions.
3. The **integration consumption guide** so each downstream consumer
   imports the right fixtures and runs the right assertions.
4. The immutable **stable-release artifact** that proves upgrade behavior from
   bytes emitted under a public version instead of a current-code test object.

The matrix is enforced at CI time via `tests/shared/runCapsule.test.ts`;
adding a new fixture without updating this doc is allowed but
strongly discouraged — the doc is the only place a reviewer can
verify coverage by reading.

## Dimensions

| # | Dimension | Where the assertion lives |
|---|---|---|
| 1 | Schema round-trip per fixture | `runCapsule.test.ts → "parseRunCapsule + JSON round-trip (per fixture)"` |
| 2 | Builder shape (defaults / overrides / hash determinism) | `runCapsule.test.ts → "buildRunCapsule"` |
| 3 | Sanitiser redaction proof (license / dependency / source) | `runCapsule.test.ts → "sanitizeRunCapsule — redaction proof"` |
| 4 | Stream truncation at `MAX_STREAM_BYTES` (1 MiB each) | `runCapsule.test.ts → "sanitizeRunCapsule — stream truncation"` |
| 5 | Parser version gating (migration replay, newer-app rejection) + oversized rejection | `runCapsule.test.ts → "parseRunCapsule — version gating"` |
| 6 | Parser shape validation (load-bearing fields) | `runCapsule.test.ts → "parseRunCapsule — shape validation"` |
| 7 | Summary helper format stability | `runCapsule.test.ts → "summarizeRunCapsule"` |
| 8 | `contentHash` collision-resistance smoke (10 000 inputs) | `runCapsule.test.ts → "computeContentHash — collision smoke (Dimension 8)"` |
| 9 | Stable-release upgrade journey across shared, renderer, CLI, and web boundaries | `runCapsuleStableCompatibility.test.ts` + `capsuleStableUpgrade.spec.ts` |

If a downstream integration needs an additional dimension (e.g. URL
fragment percent-encoding round-trip for share links) that dimension goes
in the consumer's own test file but MUST import from
`runCapsule.fixtures.ts` instead of inlining a capsule literal.

## Additive environment fields

`environment.runtime` names where the code actually ran, as the runner
reported it at capture (`src/shared/capsuleRuntime.ts`): `web-worker`,
`node`, `deno`, `bun`, `browser-preview`, `pyodide`, `ruby-wasm`, `go-wasm`
or `local-process`. It is optional and stays at schema version 1. Capsules
written before it, and SQL, HTTP and pipeline capsules whose `runtimeMode`
already names the engine, omit it. `capsuleRuntimeOf` reads the recorded id,
else infers one from `tab.language` and `tab.runtimeMode`; run details, Compare
and `lingua capsule verify` all go through it. A non-string value is
`invalid-field-type`; an id this build does not know is kept and read as
absent, except by `lingua capsule verify`, which refuses it as
`engine-divergent-baseline`. Replay still selects its runner from
`tab.runtimeMode`.

## Fixture catalog

`tests/shared/runCapsule.fixtures.ts` exports ten frozen capsules
plus the `ALL_FIXTURES` array. Names match the import re-exports:

| Fixture | Why it exists | Primary consumers |
|---|---|---|
| `FIXTURE_MINIMAL_JS` | Minimal happy-path, no rich output. | Settings export smoke, share-link fragment encoder default. |
| `FIXTURE_FULL_TS` | Every field populated incl. `lineResults` + `diagnostics`. | HTTP step assertion, utility pipeline step. |
| `FIXTURE_PYTHON_CHART` | Vega-Lite chart embedded under `richOutputs`. | Share-link cross-language preview test, CLI render. |
| `FIXTURE_PYTHON_ERROR` | Status `'error'` + structured stderr. | Lesson assertion (negative). |
| `FIXTURE_TIMEOUT` | Status `'timeout'` with the parent-killer message. | CLI replay status-bucket coverage. |
| `FIXTURE_STOPPED` | Status `'stopped'` (user clicked Stop). | CLI replay status-bucket coverage. |
| `FIXTURE_LARGE_STDOUT` | 1.2 MiB stdout — exercises the sanitiser truncation. | Stream-cap coverage, share-link size budget. |
| `FIXTURE_LICENSE_LEAK_PROBE` | Source content contains a fake JWT substring. | Sanitiser must NEVER strip `source.content` (capsules ARE replay artifacts); the consumer-side flow MUST surface a preview before publishing. Share-link confirmation modal. |
| `FIXTURE_DESKTOP_DEP_SUMMARY` | Desktop platform + flat dependency summary with one nested object. | Sanitiser drops nested objects + records the field in `omittedFields`. |
| `FIXTURE_LESSON_ASSERTION` | Stable timestamp + minimal env so two runs on different days byte-equal after sanitise. | Lesson expected-output reference. |

## Stable-release artifact

`tests/fixtures/capsules/v0.15.0/javascript-input-set.capsule.json` is a
byte-pinned artifact from the first public release that established the
forward-compatibility contract. It intentionally does **not** live in
`ALL_FIXTURES`: current-code builders own that catalog, while this file must
remain unchanged so it can expose compatibility regressions.

The automated journey proves all of these boundaries from the same bytes:

1. The fixture SHA-256 and `v0.15.0` provenance remain pinned.
2. The current shared parser accepts or migrates it to the current schema.
3. The renderer importer preserves source, stdin, argv, and the named input set.
4. The current CLI validates and replays it with an exact output comparison.
5. The web UI previews the old producer version, opens source without executing
   it, restores the input set, and keeps newer-schema update guidance intact.

Future stable baselines go in sibling version directories. Never regenerate or
replace an existing stable artifact with the current builder.

## Integration consumption guide

### Share links

```ts
import {
  FIXTURE_MINIMAL_JS,
  FIXTURE_LICENSE_LEAK_PROBE,
  FIXTURE_LARGE_STDOUT,
} from '../shared/runCapsule.fixtures';
```

- Use `FIXTURE_MINIMAL_JS` for the default round-trip.
- Use `FIXTURE_LICENSE_LEAK_PROBE` to assert the share modal renders
  the source content and requires explicit user confirmation before
  emitting the URL fragment.
- Use `FIXTURE_LARGE_STDOUT` to assert the URL fragment encoder
  fails closed (HTTP-error-style) rather than silently truncating
  beyond what the URL fragment can hold.

### HTTP + SQL workspace

```ts
import { FIXTURE_FULL_TS } from '../shared/runCapsule.fixtures';
```

- HTTP step emits a capsule shaped like `FIXTURE_FULL_TS` with
  `environment.runner = 'http'`. Use the fixture as a baseline.

### CLI companion

```ts
import {
  FIXTURE_MINIMAL_JS,
  FIXTURE_PYTHON_CHART,
  FIXTURE_TIMEOUT,
  FIXTURE_STOPPED,
} from '../shared/runCapsule.fixtures';
```

- `lingua capsule validate` loads fixtures through the same shared parser and
  asserts exit code 0 for every valid shape, including recorded timeout and
  stopped results.
- `lingua capsule replay` executes `FIXTURE_MINIMAL_JS` and proves exact
  status/stdout/stderr comparison. `FIXTURE_TIMEOUT` runs against a bounded
  parent-owned timeout and proves the fresh runtime result is still classified
  and compared as `timeout`.
- Tampered content hashes and browser-preview Capsules are rejected before any
  child process starts. Replay tests keep using this shared fixture catalog
  rather than creating a second CLI-only Capsule shape.

### Utility pipelines

```ts
import { FIXTURE_FULL_TS } from '../shared/runCapsule.fixtures';
```

- Pipeline step output is a capsule. Use `FIXTURE_FULL_TS` as the
  baseline shape for `step.output`.

### Importers

```ts
import { FIXTURE_FULL_TS } from '../shared/runCapsule.fixtures';
```

- cURL importer produces a capsule shaped like `FIXTURE_FULL_TS`
  with `environment.runner = 'http'`. Assert the shape.

### Lessons

```ts
import { FIXTURE_LESSON_ASSERTION } from '../shared/runCapsule.fixtures';
```

- Lesson assertion runs the user's code through `executeTabManually`,
  then JSON-compares the resulting capsule (after sanitise) to
  `FIXTURE_LESSON_ASSERTION`. Stable timestamp + minimal env in the
  fixture keeps byte-equality plausible across CI runs.

## Adding a new fixture

1. Add the export in `tests/shared/runCapsule.fixtures.ts` with a
   block comment describing the dimension it covers.
2. Append to the `ALL_FIXTURES` array so cross-cut tests pick it up.
3. Add a row to the **Fixture catalog** table above.
4. Add a row under **Integration consumption guide** if the fixture
   targets a specific downstream integration.
5. The cross-cut tests in `runCapsule.test.ts` automatically widen
   coverage — no test-file edit needed unless the fixture exercises
   a new dimension.

Stable-release artifacts follow the separate rules above; do not add them to
the current-code fixture catalog.

## Adding a new dimension

1. Add a `describe` block in `runCapsule.test.ts` named
   `"<dimension name> (Dimension N)"`.
2. Add a row to the **Dimensions** table above with the path to the
   `describe`.
3. If the dimension is invariant across every fixture, iterate
   `ALL_FIXTURES`. Otherwise add a targeted assertion on the
   relevant fixture(s).

## Anti-patterns

- **Inlining a capsule literal in a downstream test.** Use a fixture
  import. If no fixture covers the shape, add one (see above).
- **Mutating a fixture.** Fixtures are frozen-shape literals; use the
  spread operator to derive a test-local copy.
- **Asserting on `createdAt` byte-equality without overriding.** Pass
  `createdAtMs` to `buildRunCapsule` for byte-stable tests.
- **Bypassing `sanitizeRunCapsule` before serialising.** All export
  paths (Settings, palette, share links, etc.) MUST call the
  sanitiser before `JSON.stringify` so `privacy.omittedFields` is
  honest and the redactor's rule set is applied uniformly.

## Schema versioning

`CURRENT_RUN_CAPSULE_VERSION` in `src/shared/runCapsule.ts` is the
version this build writes. `parseRunCapsule` treats the version field
three ways, because each one needs a different instruction:

| Capsule version | Outcome | Reason code | What the user is told |
|---|---|---|---|
| Above current | Rejected | `capsule-from-newer-app` | Update Lingua; the file is fine. |
| Equal to current | Accepted | — | — |
| Below current, migration registered | Upgraded in place, then validated | — | — |
| Below current, no migration | Rejected | `unsupported-version` | This build can no longer read the format. |
| Not an integer >= 1 | Rejected | `unsupported-version` | Malformed, never reported as from-the-future. |

Cutting a v2 therefore means three edits in one change: add the new
shape, bump `CURRENT_RUN_CAPSULE_VERSION`, and register the
`1 -> 2` step in `CAPSULE_MIGRATIONS`. Skipping the third orphans every
capsule already in the wild; a test in `runCapsule.test.ts` fails if the
chain has a gap.

A migration step must return a plain object whose `version` is exactly
one higher than the version it read. `applyCapsuleMigrations` enforces
both and turns a violation into a parse rejection: a step that returns a
non-object would otherwise crash the field checks downstream, and one
that forgets the bump would let a half-upgraded capsule through the
final cast. Steps that throw are caught the same way.

Note the asymmetry this protects against: a build already shipped can
never learn a new reason code. That is why `capsule-from-newer-app`
exists before any v2 does — without it, the first user to open a v2
capsule in an old build would get a message telling them their file is
broken.
