/**
 * Impure router that turns a detected {@link PasteIntent}
 * into the right import action by DELEGATING to the already-shipped importers:
 *
 *   - share-link  -> `decodeShareFragment` + `editorStore.addTab` (mirrors the
 *                    boot import in `useShareLinkBoot`)
 *   - capsule     -> `CapsuleImportOverlay` pre-filled for confirm-first import
 *   - curl        -> build an `HttpRequestV1` + `workspaceToolStore.createRequest`
 *                    + `openHttpWorkspaceTab` (mirrors `useImportPreview`'s
 *                    `curl-http` confirm branch)
 *   - stack-trace -> emit the existing `file.open` command (reveals
 *                    within-tab today; opens cross-file once multi-file lands)
 *   - large-json  -> open a new `json` editor tab with the blob
 *
 * On a content import (everything except stack-trace navigation) the literal
 * text the paste inserted is stripped from the source buffer via
 * `pushEditOperations`, so e.g. a pasted share link does not also linger as raw
 * text — matching the spec's "abre … sin pegar el texto". The strip is a normal
 * Monaco edit, so Cmd+Z restores the paste.
 *
 * The router reads stores through `getState()` so it stays a plain async
 * function (not a hook) and is unit-tested with mocked stores
 * (`tests/renderer/clipboard/applyPasteIntent.test.ts`).
 */
import type { editor as MonacoEditor, IRange } from 'monaco-editor';
import { parseRunCapsule } from '../../shared/runCapsule';
import {
  createBlankHttpRequest,
  type HttpRequestV1,
} from '../../shared/httpWorkspaceSchema';
import {
  buildHttpRequestFromCurl,
  type ParsedCurl,
} from '../../shared/importers/curlImporter';
import { openHttpWorkspaceTab, openUtilitiesWorkspaceTab } from '../runtime/openWorkspaceTab';
import { setPendingCapsuleImportSource } from './pendingCapsuleImport';
import { createDefaultTab } from '../stores/editorTabUtils';
import { useEditorStore } from '../stores/editorStore';
import { safeLocalStorage } from '../stores/persistence/safeLocalStorage';
import { useUIStore } from '../stores/uiStore';
import { useUtilityWorkspaceStore } from '../stores/utilityWorkspaceStore';
import type { Language } from '../types/language';
import type { PasteIntent } from './pasteHandlers';
import { emitCommand } from '../stores/commandBus';

/**
 * Minimal Monaco surface the router needs: the model to strip the literal
 * paste from, plus the range the paste inserted. Narrowed so tests can pass a
 * tiny fake without a real editor.
 */
export interface ApplyPasteContext {
  model: Pick<MonacoEditor.ITextModel, 'getValueInRange' | 'pushEditOperations'>;
  pastedRange: IRange;
  pastedText: string;
}

/**
 * Strip the literal pasted text once the user chooses to import instead.
 *
 * The toast is intentionally non-blocking, so the user can keep typing before
 * clicking Import. Only remove the original range if it still contains the
 * exact paste we detected; otherwise leave the user's newer edit untouched.
 */
function removePastedText(ctx: ApplyPasteContext): void {
  if (ctx.model.getValueInRange(ctx.pastedRange) !== ctx.pastedText) return;
  ctx.model.pushEditOperations([], [{ range: ctx.pastedRange, text: '' }], () => null);
}

/** A readable request name: METHOD host, falling back to METHOD import. */
function deriveCurlName(parsed: Pick<ParsedCurl, 'method' | 'url'>): string {
  try {
    const { hostname } = new URL(parsed.url);
    if (hostname) return `${parsed.method} ${hostname}`;
  } catch {
    /* not a parseable URL — fall through */
  }
  return `${parsed.method} import`;
}

async function applyShareLink(fragment: string, ctx: ApplyPasteContext): Promise<boolean> {
  const { decodeShareFragment } = await import('../../shared/sharePayload');
  const result = await decodeShareFragment(fragment);
  if (!result.ok) return false;
  const { payload } = result;
  // Mirror of useShareLinkBoot.importFromHash: build a tab from the payload and
  // hand it to addTab (which strips fields the language cannot carry + enforces
  // tier gates). Kept local rather than refactoring the boot path.
  const base = createDefaultTab(payload.tab.language as Language);
  useEditorStore.getState().addTab({
    ...base,
    name: payload.tab.name,
    content: payload.source.content,
    runtimeMode: payload.modes?.runtime ?? base.runtimeMode,
    workflowMode: payload.modes?.workflow ?? base.workflowMode,
    autoLogEnabled: payload.modes?.autoLog ?? base.autoLogEnabled,
    stdinBuffer: payload.input?.stdin ?? base.stdinBuffer,
  });
  removePastedText(ctx);
  return true;
}

function applyCapsule(source: string, ctx: ApplyPasteContext): boolean {
  // Re-validate before handing off; the overlay re-decodes for its preview.
  if (!parseRunCapsule(source).ok) return false;
  // Route through the confirm-first CapsuleImportOverlay (implementation UX)
  // rather than opening a tab one-click. Stash the JSON + emit the command
  // App already consumes; the overlay decodes the seed on mount.
  setPendingCapsuleImportSource(source);
  emitCommand('capsule.openImport');
  removePastedText(ctx);
  return true;
}

async function applyCurl(source: string, ctx: ApplyPasteContext): Promise<boolean> {
  const parsed = buildHttpRequestFromCurl(source);
  if (!parsed.ok || parsed.fileBodyRejected || parsed.bodyTooLarge) return false;
  const { request: parsedRequest, droppedFlags } = parsed;
  const id = crypto.randomUUID();
  const request: HttpRequestV1 = {
    ...createBlankHttpRequest({ id, name: deriveCurlName(parsedRequest) }),
    method: parsedRequest.method,
    url: parsedRequest.url,
    headers: parsedRequest.headers.map((header) => ({ ...header })),
    ...(parsedRequest.body ? { body: { ...parsedRequest.body } } : {}),
  };
  // Monaco loads Smart Paste detection as soon as the editor mounts. Keep the
  // persisted HTTP collection behind the accepted cURL action rather than
  // downloading it with the detector for every editor session.
  const { useWorkspaceToolStore } = await import('../stores/workspaceToolStore');
  useWorkspaceToolStore.getState().createRequest(request);
  openHttpWorkspaceTab();
  // The storage adapter swallows quota errors, so keep the text when the write was lost.
  const storageKey = useWorkspaceToolStore.persist.getOptions().name ?? '';
  if (String(safeLocalStorage.getItem(storageKey)).includes(id)) removePastedText(ctx);
  if (droppedFlags.length > 0) {
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'httpWorkspace.curlImport.droppedFlagsNotice',
      values: { flags: droppedFlags.join(', ') },
    });
  }
  return true;
}

function applyStackTrace(intent: Extract<PasteIntent, { kind: 'stack-trace' }>): boolean {
  // Reuse the existing clickable-stack-frame command. The default consumer
  // reveals within-tab; a higher-priority consumer will open cross-file
  // once multi-file lands. Navigation, so the pasted trace is left in place.
  emitCommand('file.open', {
    file: intent.file ?? undefined,
    line: intent.line,
    column: intent.column,
  });
  return true;
}

/** Open `source` in a new JSON tab; false when the plan refuses the tab. */
export function openJsonTab(source: string): boolean {
  const before = useEditorStore.getState().tabs.length;
  useEditorStore.getState().addTab({ ...createDefaultTab('json'), content: source });
  return useEditorStore.getState().tabs.length > before;
}

function applyLargeJson(source: string, ctx: ApplyPasteContext): boolean {
  // A refused tab keeps the pasted text where it was.
  if (openJsonTab(source)) removePastedText(ctx);
  return true;
}

function applyUtility(
  intent: Extract<PasteIntent, { kind: 'utility' }>,
  ctx: ApplyPasteContext
): boolean {
  // Stash the one-shot seed FIRST so the panel (fresh mount or
  // already mounted) finds it when the workspace tab activates, then open
  // the Utilities workspace on the matching panel. The value moved into
  // the utility, so the literal paste is stripped like the other imports.
  useUtilityWorkspaceStore.getState().setPendingUtilityInput({
    utilityId: intent.utilityId,
    input: intent.source,
  });
  openUtilitiesWorkspaceTab(intent.utilityId);
  removePastedText(ctx);
  return true;
}

/**
 * Route a detected paste intent to its importer. Returns `true` when the import
 * was dispatched, `false` when a late re-parse failed (the caller leaves the
 * pasted text in place and may surface the importer's own error path).
 */
export async function applyPasteIntent(
  intent: PasteIntent,
  ctx: ApplyPasteContext
): Promise<boolean> {
  switch (intent.kind) {
    case 'share-link':
      return applyShareLink(intent.fragment, ctx);
    case 'capsule':
      return applyCapsule(intent.source, ctx);
    case 'curl':
      return applyCurl(intent.source, ctx);
    case 'stack-trace':
      return applyStackTrace(intent);
    case 'large-json':
      return applyLargeJson(intent.source, ctx);
    case 'utility':
      return applyUtility(intent, ctx);
    default: {
      const exhaustive: never = intent;
      return exhaustive;
    }
  }
}
