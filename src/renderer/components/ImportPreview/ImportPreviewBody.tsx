/**
 * read-only preview band for the Import
 * overlay.
 *
 * Pure presentation. Branches on the preview's `kind` discriminator:
 *
 *   - `'curl-http'`  — method pill, URL, headers table with
 *     redaction badges, body kind preview. Sensitive headers visibly
 *     redacted (the actual originals stay in the preview's `original`
 *     slot and round-trip on confirm).
 *   - `'ipynb-notebook'`  — notebook title, summary
 *     chip (cell count + dominant language), first-cells preview band.
 *
 * The summary chip shows `{total} cells · {code} code ·
 * {markdown} markdown` plus a dominant-language hint when one stands
 * out.
 */

import { useTranslation } from 'react-i18next';
import { Lock } from 'lucide-react';
import { StatusBadge } from '../ui/StatusBadge';
import { isBaselineSensitiveHttpHeader } from '../../../shared/httpSensitiveHeaders';
import type { CurlImporterPreview } from '../../../shared/importers/curlImporter';
import type {
  IpynbCellSnippet,
  IpynbImporterPreview,
} from '../../../shared/importers/ipynbImporter';
import type { LinguanbImporterPreview } from '../../../shared/importers/linguanbImporter';
import type { PlaygroundSourcePreview } from '../../../shared/importers/playgroundUrlImport';
import type {
  CollectionImporterPreview,
  ParsedCollectionRequest,
} from '../../../shared/importers/collectionTypes';
import type { ValTownImporterPreview } from '../../../shared/importers/valTownImporter';
import { languageBadgeClass } from '../../utils/languageMeta';
import { supportsRuntimeModeHere } from '../../utils/runtimeModeSupport';
import { cn } from '../../utils/cn';

type ImportPreviewBodyShape =
  | (CurlImporterPreview & { readonly kind: 'curl-http' })
  | IpynbImporterPreview
  | LinguanbImporterPreview
  | CollectionImporterPreview
  | ValTownImporterPreview
  | PlaygroundSourcePreview;

export interface ImportPreviewBodyProps {
  preview: ImportPreviewBodyShape;
}

// HTTP-verb color-coding is a domain convention (GET/POST/PUT/DELETE),
// but the hues now resolve through the DS status-token families so the
// chip stays on-system in both themes — same tones HttpStatusPill /
// StatusBadge use. GET→info, POST→success, PUT/PATCH→warning,
// DELETE→error, HEAD/OPTIONS→neutral. The fallback (NEUTRAL_METHOD_TONE)
// covers any verb not listed.
const NEUTRAL_METHOD_TONE = 'bg-bg-panel-alt text-fg-muted ring-border-subtle';
const METHOD_TONE: Record<string, string> = {
  GET: 'bg-info-bg text-info-fg ring-info-border',
  POST: 'bg-success-bg text-success-fg ring-success-border',
  PUT: 'bg-warning-bg text-warning-fg ring-warning-border',
  PATCH: 'bg-warning-bg text-warning-fg ring-warning-border',
  DELETE: 'bg-error-bg text-error-fg ring-error-border',
  HEAD: NEUTRAL_METHOD_TONE,
  OPTIONS: NEUTRAL_METHOD_TONE,
};

const REDACTED_PLACEHOLDER = '<redacted>';

const LANGUAGE_LABEL: Record<string, string> = {
  javascript: 'JS',
  typescript: 'TS',
  python: 'PY',
  go: 'GO',
};

export function ImportPreviewBody({ preview }: ImportPreviewBodyProps) {
  if (preview.kind === 'ipynb-notebook' || preview.kind === 'linguanb-notebook') {
    return <NotebookPreviewBand preview={preview} />;
  }
  if (preview.kind === 'http-collection') {
    return <CollectionPreviewBand preview={preview} />;
  }
  if (preview.kind === 'playground-source') {
    return <PlaygroundSourcePreviewBand preview={preview} />;
  }
  if (preview.kind === 'val-town') {
    return <ValTownPreviewBand preview={preview} />;
  }
  return <CurlPreviewBand preview={preview} />;
}

const MAX_PREVIEW_VALS = 6;
const MAX_PREVIEW_ENV_BADGES = 24;
const MAX_PREVIEW_ESM_IMPORTS = 12;

function ValTownPreviewBand({ preview }: { preview: ValTownImporterPreview }) {
  const { t } = useTranslation();
  const firstVal = preview.vals[0];
  const snippet = firstVal
    ? firstVal.code.split('\n').slice(0, 18).join('\n')
    : '';
  const visibleVals = preview.vals.slice(0, MAX_PREVIEW_VALS);
  const hiddenValCount = preview.vals.length - visibleVals.length;
  const visibleEnv = preview.envPlaceholders.slice(0, MAX_PREVIEW_ENV_BADGES);
  const hiddenEnvCount = preview.envPlaceholders.length - visibleEnv.length;
  const visibleEsmImports = preview.esmTownImports.slice(0, MAX_PREVIEW_ESM_IMPORTS);
  const hiddenEsmImportCount = preview.esmTownImports.length - visibleEsmImports.length;
  const showDenoRuntimeBadge = supportsRuntimeModeHere('deno');
  return (
    <div
      data-testid="import-preview-body"
      data-preview-kind="val-town"
      className="grid gap-3 rounded-md border border-border-subtle bg-bg-inset p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <StatusBadge tone="info">
          {t('importPreview.format.valTown')}
        </StatusBadge>
        {showDenoRuntimeBadge ? (
          <StatusBadge tone="neutral">
            {t('importPreview.valTown.runtimeBadge')}
          </StatusBadge>
        ) : null}
        <span
          data-testid="import-preview-val-town-count"
          className="text-caption text-fg-subtle"
        >
          {t('importPreview.valTown.summary', { count: preview.vals.length })}
        </span>
      </header>

      <ul
        role="list"
        data-testid="import-preview-val-town-list"
        className="grid gap-1.5"
      >
        {visibleVals.map((val, index) => (
          <li
            key={`${val.name}-${index}`}
            className="flex items-center justify-between gap-2 rounded border border-border-subtle bg-bg-panel px-2.5 py-1.5 text-caption"
          >
            <span className="min-w-0 truncate font-mono text-fg-base">
              {val.filename}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-fg-subtle">
              <StatusBadge tone="neutral">{val.kind}</StatusBadge>
              <span>{val.lineCount}</span>
            </span>
          </li>
        ))}
        {hiddenValCount > 0 ? (
          <li className="px-2.5 py-1 text-caption text-fg-subtle">
            +{hiddenValCount}
          </li>
        ) : null}
      </ul>

      {preview.envPlaceholders.length > 0 ? (
        <div
          data-testid="import-preview-val-town-env"
          className="flex flex-wrap items-center gap-1.5 text-caption text-fg-subtle"
        >
          <span className="font-medium text-fg-muted">
            {t('importPreview.valTown.envPlaceholdersLabel')}
          </span>
          {visibleEnv.map((key) => (
            <code
              key={key}
              className="rounded border border-border-subtle bg-bg-panel px-1.5 py-0.5 font-mono text-eyebrow text-fg-base"
            >
              {key}
            </code>
          ))}
          {hiddenEnvCount > 0 ? (
            <span className="text-eyebrow text-fg-subtle">+{hiddenEnvCount}</span>
          ) : null}
        </div>
      ) : null}

      {preview.esmTownImports.length > 0 ? (
        <div
          data-testid="import-preview-val-town-esm-imports"
          className="flex flex-wrap items-center gap-1.5 text-caption text-fg-subtle"
        >
          <span className="font-medium text-fg-muted">
            {t('importPreview.valTown.esmTownImportsLabel')}
          </span>
          {visibleEsmImports.map((specifier) => (
            <code
              key={specifier}
              className="rounded border border-border-subtle bg-bg-panel px-1.5 py-0.5 font-mono text-eyebrow text-fg-base"
            >
              {specifier}
            </code>
          ))}
          {hiddenEsmImportCount > 0 ? (
            <span className="text-eyebrow text-fg-subtle">+{hiddenEsmImportCount}</span>
          ) : null}
        </div>
      ) : null}

      {firstVal ? (
        <pre
          data-testid="import-preview-val-town-source"
          className="max-h-[200px] overflow-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-bg-panel p-3 font-mono text-eyebrow text-fg-base"
        >
          {snippet}
          {firstVal.lineCount > 18 ? '\n…' : ''}
        </pre>
      ) : null}
    </div>
  );
}

function PlaygroundSourcePreviewBand({
  preview,
}: {
  preview: PlaygroundSourcePreview;
}) {
  const { t } = useTranslation();
  const snippet = preview.source
    .split(/\r\n|\r|\n/u)
    .slice(0, 24)
    .join('\n');
  return (
    <div
      data-testid="import-preview-body"
      data-preview-kind="playground-source"
      className="grid gap-3 rounded-md border border-border-subtle bg-bg-inset p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <StatusBadge tone="info">
          {t(`importPreview.playground.provider.${preview.provider}`)}
        </StatusBadge>
        <StatusBadge tone="neutral">
          {LANGUAGE_LABEL[preview.language] ?? preview.language}
        </StatusBadge>
        <span
          data-testid="import-preview-playground-title"
          className="min-w-0 flex-1 truncate font-mono text-body-sm text-fg-base"
          title={preview.title}
        >
          {preview.title}
        </span>
      </header>
      <div className="flex flex-wrap gap-2 text-caption text-fg-subtle">
        <span data-testid="import-preview-playground-lines">
          {t('importPreview.playground.summary', {
            count: preview.lineCount,
            lines: preview.lineCount,
            bytes: preview.sourceBytes,
          })}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {preview.fetchedRemotely
            ? t('importPreview.playground.sourceRemote')
            : t('importPreview.playground.sourceLocal')}
        </span>
      </div>
      <pre
        data-testid="import-preview-playground-source"
        className="max-h-[240px] overflow-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-bg-panel p-3 font-mono text-eyebrow text-fg-base"
      >
        {snippet}
        {preview.lineCount > 24 ? '\n…' : ''}
      </pre>
    </div>
  );
}

/** Count of headers whose name is a baseline-sensitive header (their
 * values are redacted on display; originals round-trip on confirm). */
function countSensitiveHeaders(request: ParsedCollectionRequest): number {
  return request.headers.filter((h) => isBaselineSensitiveHttpHeader(h.name))
    .length;
}

// ---------------------------------------------------------------------------
// cURL preview
// ---------------------------------------------------------------------------

function CurlPreviewBand({ preview }: { preview: CurlImporterPreview }) {
  const { t } = useTranslation();
  const { redacted } = preview;
  const methodTone = METHOD_TONE[redacted.method] ?? NEUTRAL_METHOD_TONE;
  const hasRedactedHeader = redacted.headers.some(
    (h) => h.value === REDACTED_PLACEHOLDER
  );

  return (
    <div
      data-testid="import-preview-body"
      data-preview-kind="curl-http"
      className="grid gap-3 rounded-md border border-border-subtle bg-bg-inset p-3"
    >
      <header className="flex items-center gap-2">
        <span
          data-testid="import-preview-method"
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-eyebrow font-bold uppercase tracking-wider ring-1',
            methodTone
          )}
        >
          {redacted.method}
        </span>
        <span
          data-testid="import-preview-url"
          className="min-w-0 flex-1 truncate font-mono text-body-sm text-fg-base"
          title={redacted.url}
        >
          {redacted.url}
        </span>
      </header>

      {redacted.headers.length > 0 ? (
        <section className="grid gap-1">
          <div className="text-eyebrow font-bold uppercase tracking-wider text-fg-subtle">
            {t('importPreview.preview.headersLabel')}
            <span className="ml-2 text-fg-subtle/70">({redacted.headers.length})</span>
          </div>
          <ul
            role="list"
            data-testid="import-preview-headers"
            className="grid gap-0.5 rounded border border-border-subtle bg-bg-panel p-2"
          >
            {redacted.headers.map((header, idx) => {
              const isRedacted = header.value === REDACTED_PLACEHOLDER;
              return (
                <li
                  key={`${header.name}-${idx}`}
                  data-redacted={isRedacted}
                  className="flex items-center gap-2 font-mono text-eyebrow"
                >
                  <span className="min-w-[120px] shrink-0 truncate text-fg-subtle">
                    {header.name}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      isRedacted
                        ? 'inline-flex items-center gap-1 text-warning-fg'
                        : 'text-fg-base'
                    )}
                  >
                    {isRedacted ? (
                      <>
                        <Lock size={9} aria-hidden="true" />
                        {REDACTED_PLACEHOLDER}
                      </>
                    ) : (
                      header.value
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {hasRedactedHeader ? (
            <p
              data-testid="import-preview-redacted-hint"
              className="text-eyebrow text-fg-subtle"
            >
              {t('importPreview.preview.redactedHeaderHint')}
            </p>
          ) : null}
        </section>
      ) : null}

      {redacted.body ? (
        <section className="grid gap-1">
          <div className="text-eyebrow font-bold uppercase tracking-wider text-fg-subtle">
            {t('importPreview.preview.bodyLabel')}
            <span className="ml-2 text-fg-subtle/70">({redacted.body.kind})</span>
          </div>
          <pre
            data-testid="import-preview-body-content"
            className="max-h-[200px] overflow-auto whitespace-pre-wrap break-all rounded bg-bg-panel p-2 font-mono text-eyebrow text-fg-base"
          >
            {!redacted.body.content || redacted.body.content.length === 0
              ? '(empty)'
              : redacted.body.content}
          </pre>
        </section>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// `.ipynb` preview
// ---------------------------------------------------------------------------

function NotebookPreviewBand({
  preview,
}: {
  preview: IpynbImporterPreview | LinguanbImporterPreview;
}) {
  const { t } = useTranslation();
  const { cellCounts, dominantLanguage, title, cellSnippets } = preview;
  // A `.linguanb` import is the lossless native
  // format; flag it with a success-tone badge so the user sees it
  // preserves everything, distinct from the lossy `.ipynb` (info tone).
  const isLossless = preview.kind === 'linguanb-notebook';

  return (
    <div
      data-testid="import-preview-body"
      data-preview-kind={preview.kind}
      className="grid gap-3 rounded-md border border-border-subtle bg-bg-inset p-3"
    >
      <header className="flex items-center gap-2">
        <span data-testid="import-preview-ipynb-badge" className="inline-flex">
          <StatusBadge tone={isLossless ? 'success' : 'info'}>
            {isLossless
              ? t('importPreview.linguanb.badge')
              : t('importPreview.notebook.badge')}
          </StatusBadge>
        </span>
        <span
          data-testid="import-preview-notebook-title"
          className="min-w-0 flex-1 truncate font-mono text-body-sm text-fg-base"
          title={title}
        >
          {title}
        </span>
      </header>

      <section className="flex flex-wrap items-center gap-2">
        <span data-testid="import-preview-notebook-summary" className="inline-flex">
          <StatusBadge tone="neutral">
            {t('importPreview.notebook.summary', {
              cells: cellCounts.total,
              code: cellCounts.code,
              markdown: cellCounts.markdown,
            })}
          </StatusBadge>
        </span>
        <span data-testid="import-preview-notebook-language" className="inline-flex">
          <StatusBadge tone="neutral">
            {dominantLanguage
              ? t('importPreview.notebook.dominantLanguage', {
                  language: LANGUAGE_LABEL[dominantLanguage] ?? dominantLanguage,
                })
              : t('importPreview.notebook.dominantLanguageMixed')}
          </StatusBadge>
        </span>
        {cellCounts.droppedRaw > 0 ? (
          <span data-testid="import-preview-notebook-dropped" className="inline-flex">
            <StatusBadge tone="warning">
              {t('importPreview.notebook.droppedRawCells', {
                count: cellCounts.droppedRaw,
              })}
            </StatusBadge>
          </span>
        ) : null}
      </section>

      {cellSnippets.length > 0 ? (
        <section className="grid gap-1">
          <div className="text-eyebrow font-bold uppercase tracking-wider text-fg-subtle">
            {t('importPreview.notebook.cellSnippetsTitle')}
          </div>
          <ul
            role="list"
            data-testid="import-preview-notebook-snippets"
            className="grid gap-1"
          >
            {cellSnippets.map((snippet, idx) => (
              <li
                key={`snippet-${idx}`}
                data-cell-kind={snippet.kind}
                className="rounded border border-border-subtle bg-bg-panel p-2"
              >
                <CellSnippetRow snippet={snippet} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function CellSnippetRow({ snippet }: { snippet: IpynbCellSnippet }) {
  const { t } = useTranslation();
  const isCode = snippet.kind === 'code';
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'inline-flex h-4 items-center rounded px-1.5 text-micro font-bold uppercase tracking-wider',
            isCode && snippet.language
              ? languageBadgeClass(snippet.language)
              : 'bg-bg-panel-alt text-fg-muted'
          )}
        >
          {isCode
            ? t('importPreview.notebook.cellSnippetCode', {
                language: snippet.language
                  ? LANGUAGE_LABEL[snippet.language] ?? snippet.language
                  : 'JS',
              })
            : t('importPreview.notebook.cellSnippetMarkdown')}
        </span>
        {isCode && snippet.outputCount !== undefined && snippet.outputCount > 0 ? (
          <span className="text-eyebrow text-fg-subtle">
            ({snippet.outputCount})
          </span>
        ) : null}
      </div>
      <pre className="whitespace-pre-wrap break-all font-mono text-eyebrow text-fg-base">
        {snippet.preview.length > 0 ? snippet.preview : '(empty)'}
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Postman / Bruno collection preview
// ---------------------------------------------------------------------------

function CollectionPreviewBand({
  preview,
}: {
  preview: CollectionImporterPreview;
}) {
  const { t } = useTranslation();
  const { source, title, requests, counts } = preview;
  const badgeLabel =
    source === 'bruno'
      ? t('importPreview.collection.badgeBruno')
      : t('importPreview.collection.badgePostman');

  return (
    <div
      data-testid="import-preview-body"
      data-preview-kind="http-collection"
      data-collection-source={source}
      className="grid gap-3 rounded-md border border-border-subtle bg-bg-inset p-3"
    >
      <header className="flex items-center gap-2">
        <span data-testid="import-preview-collection-badge" className="inline-flex">
          <StatusBadge tone="info">{badgeLabel}</StatusBadge>
        </span>
        <span
          data-testid="import-preview-collection-title"
          className="min-w-0 flex-1 truncate font-mono text-body-sm text-fg-base"
          title={title}
        >
          {title}
        </span>
      </header>

      <section className="flex flex-wrap items-center gap-2">
        <span data-testid="import-preview-collection-summary" className="inline-flex">
          <StatusBadge tone="neutral">
            {t('importPreview.collection.summary', {
              requests: counts.total,
              folders: counts.folders,
            })}
          </StatusBadge>
        </span>
        {counts.truncated > 0 ? (
          <span data-testid="import-preview-collection-truncated" className="inline-flex">
            <StatusBadge tone="warning">
              {t('importPreview.collection.truncated', {
                count: counts.truncated,
              })}
            </StatusBadge>
          </span>
        ) : null}
        {counts.variablesResolved !== undefined && counts.variablesResolved > 0 ? (
          <span data-testid="import-preview-collection-variables" className="inline-flex">
            <StatusBadge tone="success">
              {t('importPreview.collection.variablesResolved', {
                count: counts.variablesResolved,
              })}
            </StatusBadge>
          </span>
        ) : null}
        {counts.variablesResolvedFromEnv !== undefined &&
        counts.variablesResolvedFromEnv > 0 ? (
          <span
            data-testid="import-preview-collection-variables-env"
            className="inline-flex"
          >
            <StatusBadge tone="info">
              {t('importPreview.collection.variablesFromEnv', {
                count: counts.variablesResolvedFromEnv,
              })}
            </StatusBadge>
          </span>
        ) : null}
      </section>

      {preview.unresolvedVariableNames &&
      preview.unresolvedVariableNames.length > 0 ? (
        <section
          className="grid gap-1"
          data-testid="import-preview-collection-unresolved"
        >
          <div className="text-eyebrow font-bold uppercase tracking-wider text-fg-subtle">
            {t('importPreview.collection.unresolvedTitle')}
          </div>
          <ul role="list" className="flex flex-wrap gap-1">
            {preview.unresolvedVariableNames.map((name) => (
              <li
                key={name}
                data-unresolved-var={name}
                className="rounded bg-warning-bg px-1.5 py-0.5 font-mono text-micro text-warning-fg"
              >
                {`{{${name}}}`}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="grid gap-1">
        <div className="text-eyebrow font-bold uppercase tracking-wider text-fg-subtle">
          {t('importPreview.collection.requestsTitle')}
        </div>
        <ul
          role="list"
          data-testid="import-preview-collection-requests"
          className="grid max-h-[260px] gap-1 overflow-auto rounded border border-border-subtle bg-bg-panel p-2"
        >
          {requests.map((request, idx) => (
            <li
              key={`req-${idx}`}
              data-request-method={request.method}
              className="flex items-center gap-2"
            >
              <CollectionRequestRow request={request} />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function CollectionRequestRow({
  request,
}: {
  request: ParsedCollectionRequest;
}) {
  const { t } = useTranslation();
  const methodTone = METHOD_TONE[request.method] ?? NEUTRAL_METHOD_TONE;
  const sensitiveCount = countSensitiveHeaders(request);
  return (
    <>
      <span
        className={cn(
          'inline-flex w-14 shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 text-micro font-bold uppercase tracking-wider ring-1',
          methodTone
        )}
      >
        {request.method}
      </span>
      <div className="grid min-w-0 flex-1">
        <span className="truncate text-caption text-fg-base" title={request.name}>
          {request.name}
        </span>
        <span
          className="truncate font-mono text-micro text-fg-subtle"
          title={request.displayUrl ?? request.url}
        >
          {request.displayUrl ?? request.url}
        </span>
      </div>
      {sensitiveCount > 0 ? (
        <span
          className="inline-flex shrink-0 items-center gap-0.5 text-micro text-warning-fg"
          title={t('importPreview.collection.redactedHeaderHint')}
          data-testid="import-preview-collection-redacted"
        >
          <Lock size={9} aria-hidden="true" />
          {sensitiveCount}
        </span>
      ) : null}
    </>
  );
}
