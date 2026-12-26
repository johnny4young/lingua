/**
 * Importer adapter contract.
 *
 * Importers turn an external payload (cURL command, `.ipynb` JSON,
 * Postman collection, etc.) into a Lingua domain object the user can
 * confirm into a workspace. URL-backed flows are modeled separately because
 * their async cancellation and network policy do not fit this synchronous
 * adapter contract.
 *
 * Three-phase contract — every adapter implements all three:
 *
 *   1. `detect(source)` — fast probe: does this look like our format?
 *      Used by the registry's "auto-pick the importer" hook so the
 *      user doesn't have to choose `curl-http` vs `ipynb` etc. by
 *      hand.
 *   2. `preview(source)` — parse to a preview shape. Surfaces
 *      `warnings: string[]` for lossy features we silently dropped
 *      (e.g. `-F file=@photo.jpg` in cURL). Returns a discriminated
 *      `{ ok: true, preview, warnings } | { ok: false, reason }`.
 *   3. `import(preview)` — commit. Builds the canonical domain
 *      object (today: `HttpRequestV1`) that the caller writes
 *      into the appropriate Zustand store.
 *
 * Closed-enum reject reasons keep the surface honest: every reject
 * has a code, and the UI maps codes to localized copy without
 * relying on free-form error strings.
 *
 * Privacy posture:
 *
 *   - Importers run entirely in the renderer. NO IPC, NO network
 *     fetches.
 *   - Sensitive headers (`Authorization`, `Cookie`, etc. — the
 *     `BASELINE_SENSITIVE_HEADERS` set) are REDACTED in the
 *     preview shape so the user's screen never displays them, even
 *     mid-import. The actual `HttpRequestV1` written on confirm
 *     keeps the unredacted value — that's the whole point of
 *     importing.
 *   - Telemetry (`import.applied`) carries only the closed importer
 *     id + status + size bucket. NO URL, NO header values, NO body
 *     content on the wire.
 */

/**
 * Closed enum of importer ids. `'curl-http'` came first;
 * `'ipynb-notebook'` followed (2026-05-27), then (2026-05-28)
 * `'postman-collection'` + `'bruno-collection'`, then
 * (2026-06-21) `'linguanb-notebook'` — the lossless native
 * notebook document (counterpart to the lossy `.ipynb` import). Async URL
 * imports belong to `IMPORT_FLOW_IDS`, not this adapter registry enum.
 *
 * Mirrored on `update-server/src/telemetry.ts` as
 * `IMPORTER_IDS_SET` — see the parity test there.
 */
export const IMPORTER_IDS = [
  'curl-http',
  'ipynb-notebook',
  'postman-collection',
  'bruno-collection',
  'linguanb-notebook',
  'val-town',
] as const;
export type ImporterId = (typeof IMPORTER_IDS)[number];

/**
 * User-visible import flows include every synchronous registry adapter plus
 * renderer-coordinated async sources. Keep telemetry keyed to this wider set
 * without pretending a network loader is a synchronous importer adapter.
 */
export const IMPORT_FLOW_IDS = [...IMPORTER_IDS, 'playground-url'] as const;
export type ImportFlowId = (typeof IMPORT_FLOW_IDS)[number];

/**
 * Closed enum of reject reasons. Adding new reasons is allowed
 * (additive); renaming/removing breaks i18n keys + downstream
 * branching, so don't.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- canonical tuple for the exported literal union
const IMPORTER_REJECT_REASONS = [
  'empty-input',
  'unrecognized-format',
  'malformed',
  'unsupported-feature',
] as const;
export type ImporterRejectReason = (typeof IMPORTER_REJECT_REASONS)[number];

/**
 * Closed enum of lossy-feature warning codes. Each adapter
 * declares which codes it can emit. The UI maps codes to localized
 * hint copy via `importPreview.warning.lossy.<code>` keys.
 *
 * The current codes are cURL-specific; future adapters add their own
 * (e.g. `'notebook-cell-output-stripped'` for `.ipynb`).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- canonical tuple for the exported literal union
const IMPORTER_LOSSY_WARNINGS = [
  'curl-data-binary-file',
  'curl-multipart-form',
  'curl-basic-auth',
  'curl-cookie-jar',
  'curl-cookie-write',
  'curl-output-file',
  'curl-other-flag',
  // `.ipynb` adapter lossy codes. The `.ipynb`
  // → `NotebookV1` mapping is intentionally lossy:
  //   - `cell_type: 'raw'` cells are dropped (Lingua has no raw kind);
  //   - rich outputs (`image/png`, `text/html`, `application/json`,
  //     etc.) are dropped, only the `text/plain` MIME variant survives
  //     as a `NotebookCellOutputV1`;
  //   - cells whose kernelspec language is not in
  //     `NOTEBOOK_CELL_LANGUAGES` (JS / TS / Python) fall
  //     back to JS with `ipynb-unknown-language`;
  //   - cells with `execute_count` metadata lose it on import (only
  //     content + outputs survive).
  // future work promotes via rich outputs +
  // round-trip export.
  'ipynb-raw-cell-dropped',
  'ipynb-rich-output-dropped',
  'ipynb-unknown-language',
  'ipynb-execute-result-stripped',
  // Postman / Bruno collection lossy codes. A
  // collection import is intentionally lossy: Postman's auth helpers,
  // pre-request / test scripts, environment variables, and non-text
  // body modes have no Lingua HTTP-workspace equivalent, so they are
  // surfaced as warnings rather than silently dropped.
  //   - `postman-auth-helper`: a Postman or Bruno `auth` helper (basic /
  //     apikey / oauth) we could not flatten to a single header (bearer
  //     IS mapped).
  //   - `postman-prerequest-script` / `postman-test-script`: the
  //     `event` scripts are dropped (Lingua has no scripting runtime).
  //   - `postman-variable`: a `{{var}}` STATIC placeholder left literal
  //     because no matching collection-level variable was found (an
  //     environment / globals-file var we don't read, or a typo).
  //     Collection-level `variable` entries ARE now resolved on import,
  //     so this fires only for what stayed unresolved.
  //   - `postman-dynamic-variable`: a Postman dynamic `{{$guid}}` /
  //     `{{$timestamp}}` / `{{$randomInt}}` placeholder — resolved by
  //     Postman at send time, never from the collection, so it is left
  //     literal and flagged distinctly so the user knows it's a runtime
  //     value, not a missing definition.
  //   - `postman-graphql-body`: GraphQL body kept as raw text only.
  //   - `postman-formdata-file`: multipart / file-upload body parts
  //     are not importable; the text parts survive.
  //   - `bruno-script-dropped`: classic `.bru` scripts/tests or
  //     OpenCollection runtime scripts/assertions.
  //   - `bruno-settings-dropped`: non-default redirect, timeout, and
  //     URL-encoding settings have no portable HTTP-workspace equivalent.
  //   - `bruno-auth-inherit`: Bruno `auth: inherit` delegates to folder or
  //     collection auth that Lingua does not resolve.
  //   - `bruno-request-skipped`: one or more files in a Bruno folder could
  //     not be imported (invalid or unsupported) and were skipped.
  //   - `bruno-graphql-vars-unparsed`: GraphQL variables were not valid JSON
  //     (nor valid JSON with Lingua `{{var}}` placeholders) and were kept as
  //     a string value.
  'postman-auth-helper',
  'postman-prerequest-script',
  'postman-test-script',
  'postman-variable',
  'postman-dynamic-variable',
  'postman-graphql-body',
  'postman-formdata-file',
  'bruno-script-dropped',
  'bruno-settings-dropped',
  'bruno-auth-inherit',
  'bruno-request-skipped',
  'bruno-graphql-vars-unparsed',
  'val-town-secrets-stripped',
  'val-town-env-placeholders',
  'val-town-cloud-binding',
  'val-town-cron-schedule',
  'val-town-truncated',
] as const;
export type ImporterLossyWarning = (typeof IMPORTER_LOSSY_WARNINGS)[number];

/**
 * `.ipynb` adapter's internal reject taxonomy.
 *
 * Surfaced via `ImporterPreviewOutcome.detail` (NOT a new closed
 * enum on the outer outcome) so the generic `IMPORTER_REJECT_REASONS`
 * shape stays uniform across every importer. The UI reads
 * `detail` when the reason is `'malformed'` / `'unsupported-feature'`
 * to render a more specific localized hint via
 * `importPreview.reject.ipynb.<code>` keys.
 *
 * `'malformed-json'` and `'invalid-shape'` map outward to
 * `IMPORTER_REJECT_REASONS = 'malformed'`. `'wrong-version'`,
 * `'oversized'`, and `'too-many-cells'` map to `'unsupported-feature'`.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- canonical tuple for the exported literal union
const IPYNB_REJECT_REASONS = [
  'malformed-json',
  'wrong-version',
  'invalid-shape',
  'oversized',
  'too-many-cells',
] as const;
export type IpynbRejectReason = (typeof IPYNB_REJECT_REASONS)[number];

/**
 * Closed enum of `.ipynb` warning kinds
 * surfaced via the `import.notebook_warnings_surfaced` telemetry
 * event. The renderer derives `dominantKind` from the warnings
 * array on a successful import; if no warnings, the event does NOT
 * fire.
 *
 * Mirrored on `update-server/src/telemetry.ts` as
 * `NOTEBOOK_WARNING_KINDS_SET` — parity test there.
 */
export const NOTEBOOK_WARNING_KINDS = [
  'raw-cell-dropped',
  'rich-output-dropped',
  'unknown-language',
  'execute-result-stripped',
] as const;
export type NotebookWarningKind = (typeof NOTEBOOK_WARNING_KINDS)[number];

/**
 * Postman Collection adapter's internal reject
 * taxonomy. Surfaced via `ImporterPreviewOutcome.detail` (same
 * pattern as `IPYNB_REJECT_REASONS`) so the generic
 * `IMPORTER_REJECT_REASONS` shape stays uniform across importers.
 *
 * Outward mapping (to `IMPORTER_REJECT_REASONS`):
 *   - `'malformed-json'` / `'invalid-shape'` → `'malformed'`.
 *   - `'wrong-version'` / `'empty-collection'` / `'oversized'` →
 *     `'unsupported-feature'`.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- canonical tuple for the exported literal union
const POSTMAN_REJECT_REASONS = [
  'malformed-json',
  'wrong-version',
  'invalid-shape',
  'empty-collection',
  'oversized',
] as const;
export type PostmanRejectReason = (typeof POSTMAN_REJECT_REASONS)[number];

/**
 * Bruno request / directory adapter's internal reject taxonomy.
 * Surfaced via `ImporterPreviewOutcome.detail`. Outward mapping:
 *   - `'malformed'` / `'invalid-shape'` → `'malformed'`.
 *   - `'empty-input'` → `'empty-input'`.
 *   - directory limit and unreadable failures → `'unsupported-feature'`.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- canonical tuple for the exported literal union
const BRUNO_REJECT_REASONS = [
  'empty-input',
  'malformed',
  'invalid-shape',
  'directory-not-collection',
  'directory-empty',
  'directory-too-many-files',
  'directory-oversized',
  'directory-unreadable',
  'directory-invalid-request',
] as const;
export type BrunoRejectReason = (typeof BRUNO_REJECT_REASONS)[number];

/**
 * Result of `adapter.preview(source)`. The `preview` field is the
 * adapter's TPreview generic; the caller hands it back to
 * `adapter.import(preview)` to commit.
 *
 * `warnings` is ALWAYS an array even when empty so consumers can
 * `.map()` without nullchecks.
 */
export type ImporterPreviewOutcome<TPreview> =
  | {
      readonly ok: true;
      readonly preview: TPreview;
      readonly warnings: ReadonlyArray<ImporterLossyWarning>;
    }
  | {
      readonly ok: false;
      readonly reason: ImporterRejectReason;
      /** Optional human-readable detail; NOT user-facing copy (the UI maps `reason` → i18n key). */
      readonly detail?: string;
    };

/**
 * Generic adapter contract. `TPreview` is the parsed-but-not-yet-
 * committed shape (lets the UI render a read-only preview band);
 * `TResult` is the canonical Lingua domain object the caller
 * writes into the appropriate store on confirm.
 */
export interface ImporterAdapter<TPreview, TResult> {
  readonly id: ImporterId;
  /** i18n key for the importer's display name. */
  readonly titleKey: string;
  /** i18n key for a one-line description. */
  readonly descriptionKey: string;
  /**
   * Fast probe — does this look like our format? Should run in
   * microseconds; the registry uses it to auto-pick the right
   * importer for arbitrary pasted text.
   */
  detect(source: string): boolean;
  /**
   * Parse to a preview shape. Always settles to a discriminated
   * outcome — never throws.
   */
  preview(source: string): ImporterPreviewOutcome<TPreview>;
  /**
   * Commit the preview to the canonical domain object. Pure
   * function; the caller is responsible for writing the result
   * into the right Zustand store.
   */
  import(preview: TPreview): TResult;
}
