/**
 * Reusable "Explain this error" trigger.
 *
 * Renders nothing without the `LOCAL_AI` entitlement, so a Free user never
 * sees it. Owns the open state and mounts the consent-gated
 * `ExplainErrorDialog` unless `onOpen` opens an alternate explain surface
 * (such as the editor console's anchored panel, which may omit `code`).
 * Shared by the notebook cell row, the SQL result band, the editor console,
 * and the HTTP workspace so every surface gets the identical gate, focus
 * ring, and consent flow.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import { ExplainErrorDialog } from './ExplainErrorDialog';
import { useEntitlement } from '../../hooks/useEntitlement';
import type { runChatCompletion } from '../../runtime/aiClient';
import { runtimeNoteFor, type AiPlatform } from '../../../shared/ai/runtimeNotes';
import type { RuntimeMode } from '../../../shared/runtimeModes';
import type { SqlRemoteEngine } from '../../../shared/sqlConnections';

/** Web build sets `window.lingua.platform = 'web'`; desktop preload sets the OS. */
function currentPlatform(): AiPlatform {
  return typeof window !== 'undefined' && window.lingua?.platform === 'web'
    ? 'web'
    : 'desktop';
}

interface ExplainErrorButtonBaseProps {
  readonly errorMessage: string;
  readonly language: string;
  readonly filename?: string;
  /**
   * Per-tab JS/TS runtime mode of the failing code (console surface).
   * Surfaces without a mode omit it; the JS-family default (`worker`)
   * matches notebook cells and fresh tabs.
   */
  readonly runtimeMode?: RuntimeMode;
  /** A SQL error from a saved connection names its engine instead of Local DuckDB. */
  readonly sqlEngine?: SqlRemoteEngine;
  /**
   * Apply-&-re-run seam forwarded to the dialog: replace the surface's code
   * with the AI suggestion and re-run. Omit on surfaces with nothing to
   * patch (HTTP).
   */
  readonly onApplyFix?: (code: string) => void;
  /** Distinguishes the trigger per surface (notebook / sql / console / http). */
  readonly testId?: string;
  /** Extra classes appended to the host surface's layout. */
  readonly className?: string;
  /** Test seam forwarded to the dialog so component tests never hit the network. */
  readonly runChatCompletionImpl?: typeof runChatCompletion;
}

export type ExplainErrorButtonProps =
  | (ExplainErrorButtonBaseProps & {
      /** Opens another explain surface (the anchored panel) instead of the modal. */
      readonly onOpen: () => void;
      readonly code?: string;
    })
  | (ExplainErrorButtonBaseProps & {
      readonly onOpen?: (() => void) | undefined;
      readonly code: string;
    });

export function ExplainErrorButton({
  errorMessage,
  code,
  language,
  filename,
  runtimeMode,
  sqlEngine,
  onApplyFix,
  testId,
  className,
  runChatCompletionImpl,
  onOpen,
}: ExplainErrorButtonProps) {
  const { t } = useTranslation();
  const entitled = useEntitlement('LOCAL_AI');
  const [open, setOpen] = useState(false);
  // runtime-aware context: every surface routes through this button,
  // so the note is derived once here instead of at each caller.
  const runtimeNote = runtimeNoteFor({
    language,
    platform: currentPlatform(),
    ...(runtimeMode ? { runtimeMode } : {}),
    ...(sqlEngine ? { sqlEngine } : {}),
  });

  // No entitlement → the feature does not exist for this user. Returning null
  // (rather than a disabled/upsell button) keeps the trigger invisible on
  // Free, matching the notebook behavior the feature shipped with.
  if (!entitled) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => (onOpen ? onOpen() : setOpen(true))}
        data-testid={testId ?? 'explain-error-trigger'}
        className={`focus-ring inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-micro text-fg-muted hover:text-fg-base${
          className ? ` ${className}` : ''
        }`}
      >
        <Sparkles size={12} aria-hidden="true" />
        {t('ai.explain.title')}
      </button>
      {open ? (
        <ExplainErrorDialog
          errorMessage={errorMessage}
          code={code ?? ''}
          language={language}
          {...(filename ? { filename } : {})}
          {...(runtimeNote ? { runtimeNote } : {})}
          {...(onApplyFix ? { onApplyFix } : {})}
          {...(runChatCompletionImpl ? { runChatCompletionImpl } : {})}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
