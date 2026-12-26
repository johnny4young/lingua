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
import type { RetryableRenameCode } from '../../shared/documentWrite';
import { notifyBlockedFamily } from '../utils/blockedPath';
import { useSaveConflictStore } from './saveConflictStore';

/**
 * disk-persistence helpers extracted verbatim from `editorStore.ts`:
 * format-on-save resolution and `persistTab` (the Save / Save-As write path
 * with its capability-revoke ladder). Depends on `editorTabUtils` +
 * `editorModeHelpers` and the settings/UI stores, never on `editorStore`, so
 * `saveTabById` (in `editorSaveActions`) imports this rather than inlining it.
 *
 * The `void _drop` statements below mirror the store's rest-destructure idiom:
 * they make the field omission explicit to TypeScript/ESLint.
 */

const FORMATTER_FAILURE_NOTICE: Record<FormatterFailure, { tone: 'error' | 'info'; messageKey: string } | null> = {
  unsupported: null,
  'parse-error': { tone: 'error', messageKey: 'editor.formatOnSave.parseError' },
  'binary-missing': { tone: 'error', messageKey: 'editor.formatOnSave.binaryMissing' },
  'web-unavailable': { tone: 'info', messageKey: 'editor.formatOnSave.webUnavailable' },
  unknown: { tone: 'error', messageKey: 'editor.formatOnSave.unknownError' },
};

/**
 * Try to format `content` when `formatOnSave` is enabled and the tab's
 * language has a formatter strategy. Emits a dismissable status notice on
 * failure but never throws — we always fall back to saving the original
 * content so format issues never block persistence.
 */
async function resolveFormattedContent(
  tab: FileTab
): Promise<string> {
  const { formatOnSave } = useSettingsStore.getState();
  if (!formatOnSave) return tab.content;
  if (!isFormatterSupported(tab.language)) return tab.content;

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

/**
 * Write the tab to disk through the capability registry.
 *
 *   - If the tab already carries a `{ rootId, relativePath }` pair
 *     and we are not in Save-As, write through that capability.
 *   - Otherwise prompt the save dialog: main mints a fresh capability
 *     bound to the parent directory of the chosen target, and we
 *     write the file under that capability's relative path.
 *
 * `tab.filePath` is kept up to date as a display-only string for
 * tooltips and session-store persistence, but is never sent to an IPC
 * handler — every actual filesystem touch goes through `rootId`.
 */
/** The bridge declined the write without an error worth showing. */
export class FileWriteRejectedError extends Error {}

/** Target file remained locked by another process across every rename retry. */
export class FileLockedError extends Error {
  readonly code: RetryableRenameCode;
  readonly fileName: string;

  constructor(code: RetryableRenameCode, fileName: string) {
    super(code);
    this.name = 'FileLockedError';
    this.code = code;
    this.fileName = fileName;
  }
}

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
    // Match the destination file's current hash if it already exists, or null for a new file.
    expectedHash = null;
    try {
      const existing = await readTextAndDiskHash(asRootId(rootId), asRelativePath(relativePath));
      if (typeof existing.content === 'string') {
        expectedHash = existing.diskHash;
      }
    } catch {
      expectedHash = null;
    }
  }

  if (!rootId || !relativePath || !absolutePath) {
    return null;
  }

  const name = basename(absolutePath);
  const language = resolveFileLanguageOrPlaintext(name);
  const runtimeMode = runtimeModeForRestoredTab(language, tab.runtimeMode);
  // re-resolve the workflow mode against the
  // possibly-changed language (Save-As may flip `.js` → `.py`). The
  // coerce helper snaps an unsupported choice back to the language
  // default; this branch is the silent equivalent of the explicit
  // language-change auto-correction in `renameTab`.
  const workflowMode = workflowModeForRestoredTab(language, tab.workflowMode);
  // Save As can change the tab's language just like renameTab. Keep
  // JS / TS overrides, but drop stale auto-log flags for every other
  // language so Python / Go tabs never carry an ignored JS-only bit.
  const autoLogEnabled = languageSupportsAutoLog(language)
    ? tab.autoLogEnabled
    : undefined;
  // Same Save-As cleanup for the stdin buffer.
  // `foo.js` → `foo.go` must drop the JS-only buffer so the worker
  // never receives a value it can't honor and the tab stops
  // surfacing the Input panel.
  const stdinBuffer = languageSupportsStdin(language)
    ? tab.stdinBuffer
    : undefined;
  const inputSets = languageSupportsStdin(language) ? tab.inputSets : undefined;
  const activeInputSetId = languageSupportsStdin(language)
    ? tab.activeInputSetId
    : undefined;
  const inputArgs = languageSupportsStdin(language) ? tab.inputArgs : undefined;
  // Save-As that lands on an unsupported language
  // drops the Variables toggle. Same-language Save-As keeps it on.
  const variableInspectorEnabled =
    tab.language === language &&
    tab.variableInspectorEnabled === true &&
    VARIABLE_INSPECTOR_SUPPORTED_LANGUAGES.has(language)
      ? true
      : undefined;
  // Save-As keeps a recipe binding only when the tab
  // remains on the exact same runnable language. A cross-language save
  // would pair the old assertion pack with incompatible source syntax.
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
    // The per-tab one-shot extended-timeout
    // override is always scoped to the code the user was looking
    // at when they armed it. A Save-As that retitles or changes
    // language drops the override.
    nextRunTimeoutOverrideMs: _staleNextRunTimeoutOverride,
    variableInspectorEnabled: _staleInspectorEnabled,
    recipeBindingId: _staleRecipeBindingId,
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
    ...(variableInspectorEnabled !== undefined
      ? { variableInspectorEnabled }
      : {}),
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
      if (result.actualHash !== null) {
        try {
          const read = await readTextAndDiskHash(asRootId(rootId), asRelativePath(relativePath));
          if (typeof read.content === 'string') diskContent = read.content;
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
        isSaveAs: isSaveAsTarget,
        mintedRootId,
      });
      // Ownership of any newly minted Save As root transferred to saveConflictStore.
      mintedRootId = null;
      return null;
    }
    if (result.status === 'locked') {
      throw new FileLockedError(result.code, name);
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
