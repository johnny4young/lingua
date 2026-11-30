import {
  classifyDroppedFileName,
  classifyDroppedJsonContent,
  maxDropBytesForKind,
} from '../../shared/universalFileDrop';
import { parseHarRequests } from '../../shared/importers/harImporter';
import { createBlankHttpRequest, type HttpRequestV1 } from '../../shared/httpWorkspaceSchema';
import { createBlankSqlQuery } from '../../shared/sqlWorkspace';
import { ipynbImporterAdapter } from '../../shared/importers/ipynbImporter';
import { linguanbImporterAdapter } from '../../shared/importers/linguanbImporter';
import { postmanImporterAdapter } from '../../shared/importers/postmanImporter';
import { requestSqlImportFile } from '../components/SqlWorkspace/pendingSqlSample';
import { openHttpWorkspaceTab, openSqlWorkspaceTab } from './openWorkspaceTab';
import { createDefaultTab, useEditorStore } from '../stores/editorStore';
import { useNotebookStore } from '../stores/notebookStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../stores/workspaceToolStore';
import { setPendingCapsuleImportSource } from '../clipboard/pendingCapsuleImport';
import { emitCommand } from '../stores/commandBus';
import { pushErrorNotice, pushInfoNotice, pushSuccessNotice } from '../utils/statusNotice';

export interface UniversalDropOutcome {
  readonly handled: boolean;
  readonly target?: 'sql-data' | 'sql-query' | 'http' | 'notebook' | 'capsule' | 'editor';
  readonly reason?: 'unsupported' | 'too-large' | 'parse-error';
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function importIpynbFromText(text: string): boolean {
  const previewResult = ipynbImporterAdapter.preview(text);
  if (!previewResult.ok) return false;
  const imported = ipynbImporterAdapter.import(previewResult.preview);
  const language = imported.dominantLanguage ?? 'javascript';
  const tabId = useEditorStore.getState().addNotebookTab?.({
    title: imported.title,
    language,
  });
  if (!tabId) return false;
  const store = useNotebookStore.getState();
  store.disposeNotebookForTab(tabId);
  store.createNotebookForTab(tabId, imported.title);
  const seeded = store.getNotebookForTab(tabId);
  if (seeded) {
    for (const cell of seeded.cells) store.removeCell(tabId, cell.id);
  }
  for (const cell of imported.notebook.cells) {
    const cellId = store.addCell(
      tabId,
      null,
      cell.kind === 'markdown' ? { kind: 'markdown' } : { kind: 'code', language: cell.language }
    );
    if (cellId === null) continue;
    store.updateCellSource(tabId, cellId, cell.source);
    if (cell.kind === 'code' && cell.outputs.length > 0) {
      store.setCellOutputs(tabId, cellId, [...cell.outputs]);
    }
  }
  return true;
}

function importLinguanbFromText(text: string): boolean {
  const previewResult = linguanbImporterAdapter.preview(text);
  if (!previewResult.ok) return false;
  const imported = linguanbImporterAdapter.import(previewResult.preview);
  const language = imported.dominantLanguage ?? 'javascript';
  const tabId = useEditorStore.getState().addNotebookTab?.({
    title: imported.title,
    language,
  });
  if (!tabId) return false;
  useNotebookStore
    .getState()
    .installImportedNotebook(tabId, imported.notebook, imported.executionOrder);
  return true;
}

function importHarFromText(text: string): number {
  const parsed = parseHarRequests(text);
  if (parsed.requests.length === 0) return 0;
  const requests: HttpRequestV1[] = parsed.requests.map((entry) => {
    const blank = createBlankHttpRequest({ id: crypto.randomUUID(), name: entry.name });
    return {
      ...blank,
      method: entry.method,
      url: entry.url,
      headers: entry.headers.map((h) => ({ ...h })),
      ...(entry.body ? { body: { ...entry.body } } : {}),
    };
  });
  useWorkspaceToolStore.getState().createRequests(requests);
  openHttpWorkspaceTab();
  return requests.length;
}

function importPostmanFromText(text: string): number {
  const previewResult = postmanImporterAdapter.preview(text);
  if (!previewResult.ok) return 0;
  const imported = postmanImporterAdapter.import(previewResult.preview);
  if (imported.requests.length === 0) return 0;
  const requests: HttpRequestV1[] = imported.requests.map((entry) => {
    const blank = createBlankHttpRequest({ id: crypto.randomUUID(), name: entry.name });
    return {
      ...blank,
      method: entry.method,
      url: entry.url,
      headers: entry.headers.map((h) => ({ ...h })),
      ...(entry.body ? { body: { ...entry.body } } : {}),
    };
  });
  useWorkspaceToolStore.getState().createRequests(requests);
  openHttpWorkspaceTab();
  return requests.length;
}

/**
 * Route a dropped file anywhere in the Lingua window to the matching workspace.
 * Loaded lazily on drop so parsers and workspace stores stay out of boot chunks.
 */
export async function handleUniversalFileDrop(file: File): Promise<UniversalDropOutcome> {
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
    const query = createBlankSqlQuery({
      id: crypto.randomUUID(),
      name: stripExtension(file.name) || 'Imported SQL',
    });
    useWorkspaceSqlStore.getState().createQuery({ ...query, query: text });
    openSqlWorkspaceTab();
    pushSuccessNotice('universalDrop.openedSql', { values: { name: file.name } });
    return { handled: true, target: 'sql-query' };
  }

  if (kind === 'har') {
    const count = importHarFromText(text);
    if (count === 0) {
      pushErrorNotice('universalDrop.parseError', { values: { name: file.name } });
      return { handled: false, reason: 'parse-error' };
    }
    pushSuccessNotice('universalDrop.importedHttp', { values: { count, name: file.name } });
    return { handled: true, target: 'http' };
  }

  if (kind === 'ipynb') {
    if (!importIpynbFromText(text)) {
      pushErrorNotice('universalDrop.parseError', { values: { name: file.name } });
      return { handled: false, reason: 'parse-error' };
    }
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }

  if (kind === 'linguanb') {
    if (!importLinguanbFromText(text)) {
      pushErrorNotice('universalDrop.parseError', { values: { name: file.name } });
      return { handled: false, reason: 'parse-error' };
    }
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }

  // `.json` — sniff deterministically before opening as a scratchpad.
  const subtype = classifyDroppedJsonContent(text);
  if (subtype === 'capsule') {
    setPendingCapsuleImportSource(text);
    emitCommand('capsule.openImport');
    return { handled: true, target: 'capsule' };
  }
  if (subtype === 'har') {
    const count = importHarFromText(text);
    if (count > 0) {
      pushSuccessNotice('universalDrop.importedHttp', { values: { count, name: file.name } });
      return { handled: true, target: 'http' };
    }
  }
  if (subtype === 'postman') {
    const count = importPostmanFromText(text);
    if (count > 0) {
      pushSuccessNotice('universalDrop.importedHttp', { values: { count, name: file.name } });
      return { handled: true, target: 'http' };
    }
  }
  if (subtype === 'linguanb' && importLinguanbFromText(text)) {
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }
  if (subtype === 'ipynb' && importIpynbFromText(text)) {
    pushSuccessNotice('universalDrop.openedNotebook', { values: { name: file.name } });
    return { handled: true, target: 'notebook' };
  }

  const baseTab = createDefaultTab('javascript');
  useEditorStore.getState().addTab({
    ...baseTab,
    name: file.name,
    content: `const data = ${text.trim()};\nconsole.log(data);\n`,
  });
  pushSuccessNotice('universalDrop.openedJson', { values: { name: file.name } });
  return { handled: true, target: 'editor' };
}
