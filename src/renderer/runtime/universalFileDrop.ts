import {
  classifyDroppedFileName,
  maxDropBytesForKind,
} from '../../shared/universalFileDropKinds';
import { classifyDroppedJsonContent } from '../../shared/universalFileDrop';
import { HAR_MAX_ENTRIES, parseHarRequests } from '../../shared/importers/harImporter';
import { utf8ByteLength } from '../../shared/httpWorkspaceSchema';
import { createBlankSqlQuery } from '../../shared/sqlWorkspace';
import { ipynbImporterAdapter } from '../../shared/importers/ipynbImporter';
import { linguanbImporterAdapter } from '../../shared/importers/linguanbImporter';
import { postmanImporterAdapter } from '../../shared/importers/postmanImporter';
import type { ImportFlowId } from '../../shared/importers/types';
import { confirmImportPreview, toHttpRequest } from '../hooks/importPreviewConfirm';
import type { ImportPreviewState } from '../hooks/importPreviewModel';
import { requestSqlImportFile, requestSqlImportFiles } from '../components/SqlWorkspace/pendingSqlSample';
import { openHttpWorkspaceTab, openSqlWorkspaceTab } from './openWorkspaceTab';
import { createDefaultTab, useEditorStore } from '../stores/editorStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../stores/workspaceToolStore';
import { setPendingCapsuleImportSource } from '../clipboard/pendingCapsuleImport';
import { setPendingImportSource } from '../clipboard/pendingImportSource';
import { emitCommand } from '../stores/commandBus';
import {
  pushErrorNotice,
  pushInfoNotice,
  pushSuccessNotice,
  pushWarningNotice,
} from '../utils/statusNotice';

export interface UniversalDropOutcome {
  readonly handled: boolean;
  readonly target?: 'sql-data' | 'sql-query' | 'http' | 'notebook' | 'capsule' | 'editor';
  readonly reason?: 'unsupported' | 'too-large' | 'parse-error';
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

type DropImporterId = Extract<ImportFlowId, 'linguanb-notebook' | 'postman-collection'>;

const DROP_IMPORTERS = {
  'linguanb-notebook': linguanbImporterAdapter,
  'postman-collection': postmanImporterAdapter,
} as const;

/** Reuse the Import Preview confirm step so drops get the same language fallback and telemetry. */
function confirmDroppedImport(importerId: DropImporterId, text: string) {
  const previewResult = DROP_IMPORTERS[importerId].preview(text);
  if (!previewResult.ok) return null;
  const state: ImportPreviewState = {
    phase: 'previewed',
    importerId,
    preview: previewResult.preview,
    sourceBytes: utf8ByteLength(text),
  };
  return confirmImportPreview(state).result;
}

interface UniversalDropBatchState {
  handedOffImportFilename: string | null;
}

/**
 * Preview and route a dropped `.ipynb` (or `.json` classified as `.ipynb`):
 * - oversized notebooks report their exact cap instead of a generic parse error;
 * - notebooks without resolvable language metadata open in Import Preview so
 *   the user can pick a code cell language before committing;
 * - resolved notebooks confirm directly and surface any Python magic warning.
 */
function handleDroppedIpynb(
  name: string,
  text: string,
  batchState?: UniversalDropBatchState
): UniversalDropOutcome | null {
  const previewResult = ipynbImporterAdapter.preview(text);
  if (!previewResult.ok) {
    if (previewResult.detail === 'source-oversized' || previewResult.detail === 'oversized') {
      pushErrorNotice(
        previewResult.detail === 'source-oversized'
          ? 'importPreview.reject.ipynb.source-oversized'
          : 'importPreview.reject.ipynb.oversized'
      );
      return { handled: false, reason: 'too-large' };
    }
    return null;
  }

  if (previewResult.preview.needsLanguageSelection) {
    if (batchState?.handedOffImportFilename) {
      pushInfoNotice('importPreview.notice.multipleFilesIgnored', {
        values: { filename: batchState.handedOffImportFilename },
      });
      return { handled: false };
    }
    if (batchState) {
      batchState.handedOffImportFilename = name;
    }
    setPendingImportSource(text, name);
    emitCommand('overlay.openImport');
    return { handled: true, target: 'notebook' };
  }

  const state: ImportPreviewState = {
    phase: 'previewed',
    importerId: 'ipynb-notebook',
    preview: previewResult.preview,
    sourceBytes: utf8ByteLength(text),
  };
  if (!confirmImportPreview(state).result) return null;

  if (previewResult.preview.warnings.includes('ipynb-magic-command')) {
    pushWarningNotice('importPreview.warning.lossy.ipynb-magic-command');
  } else {
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name } });
  }
  return { handled: true, target: 'notebook' };
}

function importHarFromText(text: string): { count: number; truncatedCount: number } {
  const parsed = parseHarRequests(text);
  if (parsed.requests.length === 0) return { count: 0, truncatedCount: 0 };
  const requests = parsed.requests.map((entry) => toHttpRequest(entry, entry.name));
  useWorkspaceToolStore.getState().createRequests(requests);
  openHttpWorkspaceTab();
  return { count: requests.length, truncatedCount: parsed.truncatedCount };
}

function notifyHttpImported(name: string, count: number, truncatedCount = 0): void {
  if (truncatedCount > 0) {
    pushSuccessNotice('universalDrop.importedHttpTruncated', {
      values: { count, name, truncated: truncatedCount, limit: HAR_MAX_ENTRIES },
    });
    return;
  }
  pushSuccessNotice('universalDrop.importedHttp', { values: { count, name } });
}

function notifyParseError(name: string): UniversalDropOutcome {
  pushErrorNotice('universalDrop.parseError', { values: { name } });
  return { handled: false, reason: 'parse-error' };
}

/**
 * Route a dropped file anywhere in the Lingua window to the matching workspace.
 * Loaded lazily on drop so parsers and workspace stores stay out of boot chunks.
 */
export async function handleUniversalFileDrop(file: File): Promise<UniversalDropOutcome> {
  return handleSingleUniversalFileDrop(file);
}

async function handleSingleUniversalFileDrop(
  file: File,
  batchState?: UniversalDropBatchState
): Promise<UniversalDropOutcome> {
  const kind = classifyDroppedFileName(file.name);
  if (!kind) {
    pushInfoNotice('universalDrop.unsupported', { values: { name: file.name } });
    return { handled: false, reason: 'unsupported' };
  }

  const maxBytes = maxDropBytesForKind(kind);
  if (file.size > maxBytes) {
    pushErrorNotice('universalDrop.tooLarge', { values: { name: file.name } });
    return { handled: false, reason: 'too-large' };
  }

  if (kind === 'sql-data') {
    requestSqlImportFile(file);
    openSqlWorkspaceTab();
    return { handled: true, target: 'sql-data' };
  }

  const text = await file.text();

  if (kind === 'sql-query') {
    const sqlStore = useWorkspaceSqlStore.getState();
    const query = createBlankSqlQuery({
      id: crypto.randomUUID(),
      name: stripExtension(file.name) || 'Imported SQL',
    });
    // Dropped `.sql` files always open against Local DuckDB rather than inheriting an active remote/prod connection.
    sqlStore.createQuery({
      ...query,
      query: text,
    });
    openSqlWorkspaceTab();
    pushSuccessNotice('universalDrop.openedSql', { values: { name: file.name } });
    return { handled: true, target: 'sql-query' };
  }

  if (kind === 'har') {
    const { count, truncatedCount } = importHarFromText(text);
    if (count === 0) return notifyParseError(file.name);
    notifyHttpImported(file.name, count, truncatedCount);
    return { handled: true, target: 'http' };
  }

  if (kind === 'ipynb') {
    return handleDroppedIpynb(file.name, text, batchState) ?? notifyParseError(file.name);
  }

  if (kind === 'linguanb') {
    if (!confirmDroppedImport('linguanb-notebook', text)) return notifyParseError(file.name);
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }

  // `.json`: sniff deterministically; text that is not JSON never reaches an editor.
  const classified = classifyDroppedJsonContent(text);
  if (!classified) return notifyParseError(file.name);
  const { subtype, value } = classified;
  if (subtype === 'capsule') {
    setPendingCapsuleImportSource(text);
    emitCommand('capsule.openImport');
    return { handled: true, target: 'capsule' };
  }
  if (subtype === 'har') {
    const { count, truncatedCount } = importHarFromText(text);
    if (count > 0) {
      notifyHttpImported(file.name, count, truncatedCount);
      return { handled: true, target: 'http' };
    }
  }
  if (subtype === 'postman') {
    const count = confirmDroppedImport('postman-collection', text)?.requestCount ?? 0;
    if (count > 0) {
      notifyHttpImported(file.name, count);
      return { handled: true, target: 'http' };
    }
  }
  if (subtype === 'linguanb' && confirmDroppedImport('linguanb-notebook', text)) {
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }
  if (subtype === 'ipynb') {
    const outcome = handleDroppedIpynb(file.name, text, batchState);
    if (outcome) return outcome;
  }

  // Re-serialized from the parsed value so the tab holds a data literal, never file text.
  const baseTab = createDefaultTab('javascript');
  useEditorStore.getState().addTab({
    ...baseTab,
    name: `${stripExtension(file.name)}.js`,
    content: `const data = ${JSON.stringify(value, null, 2)};\nconsole.log(data);\n`,
  });
  pushSuccessNotice('universalDrop.openedJson', { values: { name: file.name } });
  return { handled: true, target: 'editor' };
}

/**
 * Route one or more files dropped in a single window gesture. Multiple CSV or
 * Parquet files enter the SQL import queue as one batch so the second file
 * opens automatically after the first instead of tripping the busy guard.
 */
export async function handleUniversalFileDropBatch(
  files: ReadonlyArray<File>
): Promise<UniversalDropOutcome[]> {
  if (files.length === 0) return [];
  if (files.length === 1) return [await handleUniversalFileDrop(files[0]!)];

  const outcomes: UniversalDropOutcome[] = [];
  const sqlDataBatch: File[] = [];
  const batchState: UniversalDropBatchState = { handedOffImportFilename: null };

  for (const file of files) {
    try {
      const kind = classifyDroppedFileName(file.name);
      if (kind === 'sql-data') {
        const maxBytes = maxDropBytesForKind(kind);
        if (file.size > maxBytes) {
          pushErrorNotice('universalDrop.tooLarge', { values: { name: file.name } });
          outcomes.push({ handled: false, reason: 'too-large' });
        } else {
          sqlDataBatch.push(file);
          outcomes.push({ handled: true, target: 'sql-data' });
        }
      } else {
        outcomes.push(await handleSingleUniversalFileDrop(file, batchState));
      }
    } catch {
      outcomes.push(notifyParseError(file.name));
    }
  }

  if (sqlDataBatch.length > 0) {
    requestSqlImportFiles(sqlDataBatch);
    openSqlWorkspaceTab();
  }

  return outcomes;
}
