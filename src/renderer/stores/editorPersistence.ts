import type { FileTab, SaveTabOptions } from '../types/editor';
import { resolveFileLanguageOrPlaintext } from '../utils/language';
import { joinAbsolute } from '../utils/filePath';
import {
  formatSource,
  isFormatterSupported,
  type FormatterFailure,
} from '../utils/formatters';
import { useSettingsStore } from './settingsStore';
import { useUIStore } from './uiStore';
import { runtimeModeForRestoredTab, workflowModeForRestoredTab } from './editorModeHelpers';
import {
  languageSupportsAutoLog,
  languageSupportsStdin,
  VARIABLE_INSPECTOR_SUPPORTED_LANGUAGES,
} from './editorTabUtils';
import { asRelativePath, asRootId } from '../../shared/fs/brandedIds';
import { readTextAndDiskHash } from '../utils/fileDiskRead';
import { isRecipeRunnableLanguage } from '../../shared/recipeLanguages';
import { notifyBlockedFamily } from '../utils/blockedPath';
import { useSaveConflictStore } from './saveConflictStore';

/** Disk-persistence helpers: format-on-save resolution and capability-backed `persistTab`. */

const FORMATTER_FAILURE_NOTICE: Record<FormatterFailure, { tone: 'error' | 'info'; messageKey: string } | null> = {
  unsupported: null,
  'parse-error': { tone: 'error', messageKey: 'editor.formatOnSave.parseError' },
  'binary-missing': { tone: 'error', messageKey: 'editor.formatOnSave.binaryMissing' },
  'web-unavailable': { tone: 'info', messageKey: 'editor.formatOnSave.webUnavailable' },
  unknown: { tone: 'error', messageKey: 'editor.formatOnSave.unknownError' },
};

async function resolveFormattedContent(tab: FileTab): Promise<string> {
  const { formatOnSave } = useSettingsStore.getState();
  if (!formatOnSave || !isFormatterSupported(tab.language)) return tab.content;

  const result = await formatSource(tab.language, tab.content);
  if (result.ok) return result.formatted;

  const notice = FORMATTER_FAILURE_NOTICE[result.failure];
  if (notice) {
    useUIStore.getState().pushStatusNotice({
      tone: notice.tone,
      messageKey: notice.messageKey,
      values: { name: tab.name },
      detail: result.message,
    });
  }
  return tab.content;
}

function basename(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? filePath;
}

/** The bridge declined the write without an error worth showing. */
export class FileWriteRejectedError extends Error {}

/** Write the tab to disk through its capability token or a newly picked Save As target. */
export async function persistTab(
  tab: FileTab,
  forceSaveAs = false,
  options?: SaveTabOptions,
  stillTarget?: () => boolean
): Promise<
  | (FileTab & { filePath: string; rootId: string; relativePath: string })
  | null
> {
  const targetOverride = options?.targetOverride;
  let rootId: string | undefined = targetOverride ? targetOverride.rootId : tab.rootId;
  let relativePath: string | undefined = targetOverride
    ? targetOverride.relativePath
    : tab.relativePath;
  let absolutePath: string | undefined = targetOverride ? targetOverride.filePath : tab.filePath;
  let mintedRootId: string | null = targetOverride ? targetOverride.mintedRootId : null;
  let expectedHash: string | null =
    options?.expectedHashOverride !== undefined
      ? options.expectedHashOverride
      : tab.diskHash ?? null;

  const needsPicker = !targetOverride && (forceSaveAs || !rootId || !relativePath);
  const isSaveAsTarget = needsPicker || Boolean(targetOverride);
  let destinationLossyUtf8Count = 0;
  if (needsPicker) {
    const result = await window.lingua.fs.saveDialog(tab.name);
    if (result.canceled) {
      notifyBlockedFamily(result.blockedFamily);
      return null;
    }
    rootId = result.rootId;
    mintedRootId = result.rootId;
    relativePath = result.fileRelativePath;
    absolutePath = joinAbsolute(result.rootPath, result.fileRelativePath);
    expectedHash = null;
    try {
      const existing = await readTextAndDiskHash(asRootId(rootId), asRelativePath(relativePath));
      if (typeof existing.content === 'string') {
        expectedHash = existing.diskHash;
        destinationLossyUtf8Count = existing.lossyUtf8Count;
      }
    } catch {
      expectedHash = null;
    }
  }

  if (!rootId || !relativePath || !absolutePath) {
    return null;
  }

  const name = basename(absolutePath);
  const isSameOriginalFile =
    absolutePath === tab.filePath ||
    (expectedHash !== null && expectedHash === tab.diskHash);
  const targetLossyCount = needsPicker
    ? (tab.lossyUtf8Count ?? 0) > 0 && destinationLossyUtf8Count > 0 && isSameOriginalFile
      ? destinationLossyUtf8Count
      : 0
    : (tab.lossyUtf8Count ?? 0);

  if (targetLossyCount > 0 && options?.confirmLossyUtf8 !== true) {
    if (stillTarget && !stillTarget()) {
      if (mintedRootId)
        await window.lingua.fs.revokeRoot(asRootId(mintedRootId)).catch(() => {});
      return null;
    }
    useSaveConflictStore.getState().openLossySave({
      tabId: tab.id,
      tabName: name,
      rootId,
      relativePath,
      filePath: absolutePath,
      lossyUtf8Count: targetLossyCount,
      expectedHash,
      isSaveAs: isSaveAsTarget,
      mintedRootId,
    });
    return null;
  }

  const language = resolveFileLanguageOrPlaintext(name);
  const runtimeMode = runtimeModeForRestoredTab(language, tab.runtimeMode);
  const workflowMode = workflowModeForRestoredTab(language, tab.workflowMode);
  const autoLogEnabled = languageSupportsAutoLog(language) ? tab.autoLogEnabled : undefined;
  const stdinBuffer = languageSupportsStdin(language) ? tab.stdinBuffer : undefined;
  const inputSets = languageSupportsStdin(language) ? tab.inputSets : undefined;
  const activeInputSetId = languageSupportsStdin(language) ? tab.activeInputSetId : undefined;
  const inputArgs = languageSupportsStdin(language) ? tab.inputArgs : undefined;
  const variableInspectorEnabled =
    tab.language === language &&
    tab.variableInspectorEnabled === true &&
    VARIABLE_INSPECTOR_SUPPORTED_LANGUAGES.has(language)
      ? true
      : undefined;
  const recipeBindingId =
    tab.language === language && isRecipeRunnableLanguage(language)
      ? tab.recipeBindingId
      : undefined;
  const nextRunTimeoutOverrideMs =
    !isSaveAsTarget || (name === tab.name && language === tab.language)
      ? tab.nextRunTimeoutOverrideMs
      : undefined;
  const {
    autoLogEnabled: _staleAutoLogEnabled,
    stdinBuffer: _staleStdinBuffer,
    inputSets: _staleInputSets,
    activeInputSetId: _staleActiveInputSetId,
    inputArgs: _staleInputArgs,
    nextRunTimeoutOverrideMs: _staleNextRunTimeoutOverride,
    variableInspectorEnabled: _staleInspectorEnabled,
    recipeBindingId: _staleRecipeBindingId,
    lossyUtf8Count: _staleLossyUtf8Count,
    ...tabWithoutDropped
  } = tab;
  void _staleAutoLogEnabled;
  void _staleStdinBuffer;
  void _staleInputSets;
  void _staleActiveInputSetId;
  void _staleInputArgs;
  void _staleNextRunTimeoutOverride;
  void _staleInspectorEnabled;
  void _staleRecipeBindingId;
  void _staleLossyUtf8Count;
  const nextTab: FileTab & { filePath: string; rootId: string; relativePath: string } = {
    ...tabWithoutDropped,
    filePath: absolutePath,
    rootId,
    relativePath,
    name,
    language,
    runtimeMode,
    workflowMode,
    ...(autoLogEnabled !== undefined ? { autoLogEnabled } : {}),
    ...(stdinBuffer !== undefined ? { stdinBuffer } : {}),
    ...(inputSets !== undefined ? { inputSets } : {}),
    ...(activeInputSetId !== undefined ? { activeInputSetId } : {}),
    ...(inputArgs !== undefined ? { inputArgs } : {}),
    ...(variableInspectorEnabled !== undefined ? { variableInspectorEnabled } : {}),
    ...(recipeBindingId !== undefined ? { recipeBindingId } : {}),
    ...(nextRunTimeoutOverrideMs !== undefined ? { nextRunTimeoutOverrideMs } : {}),
  };
  let content: string;
  let committedHash: string;
  try {
    content = await resolveFormattedContent(nextTab);
    if (stillTarget && !stillTarget()) {
      if (mintedRootId)
        await window.lingua.fs.revokeRoot(asRootId(mintedRootId)).catch(() => {});
      return null;
    }
    const result = await window.lingua.fs.writeDocument(
      asRootId(rootId),
      asRelativePath(relativePath),
      content,
      expectedHash
    );
    if (stillTarget && !stillTarget()) {
      if (mintedRootId)
        await window.lingua.fs.revokeRoot(asRootId(mintedRootId)).catch(() => {});
      return null;
    }
    if (result.status === 'conflict') {
      let diskContent: string | null = null;
      let diskLossyUtf8Count = 0;
      if (result.actualHash !== null) {
        try {
          const read = await readTextAndDiskHash(asRootId(rootId), asRelativePath(relativePath));
          if (typeof read.content === 'string') {
            diskContent = read.content;
            diskLossyUtf8Count = read.lossyUtf8Count;
          }
        } catch {
          diskContent = null;
        }
      }
      useSaveConflictStore.getState().openConflict({
        tabId: tab.id,
        tabName: name,
        rootId,
        relativePath,
        filePath: absolutePath,
        pendingContent: content,
        diskContent,
        actualHash: result.actualHash,
        ...(diskLossyUtf8Count > 0 ? { lossyUtf8Count: diskLossyUtf8Count } : {}),
        isSaveAs: isSaveAsTarget,
        mintedRootId,
      });
      mintedRootId = null;
      return null;
    }
    committedHash = result.hash;
  } catch (error) {
    if (mintedRootId)
      await window.lingua.fs.revokeRoot(asRootId(mintedRootId)).catch(() => {});
    throw error;
  }

  return {
    ...nextTab,
    content,
    diskHash: committedHash,
    isDirty: false,
  };
}
