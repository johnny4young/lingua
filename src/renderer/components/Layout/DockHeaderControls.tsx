import { useDockActions } from '../../hooks/useDockActions';
import { AutoRunGateNotice } from '../Editor/AutoRunGateNotice';
import { AutoLogStatusPill } from '../Editor/AutoLogStatusPill';
import { RunCapsuleExportButtonHost } from '../Editor/RunCapsuleExportButtonHost';
import { ShareLinkButton } from '../Share/ShareLinkButton';
import type { OverflowMenuItem } from '../ui/OverflowMenu';
import { DockOverflowMenu } from './DockOverflowMenu';

/** Auto-run notices, capsule export and share on the dock's tab row; run state and timing live in the run meter. */
export function DockHeaderControls({ compact = false, menuLeading }: { compact?: boolean; menuLeading?: readonly OverflowMenuItem[] }) {
  const actions = useDockActions();
  return (
    <div data-testid="result-panel" className="flex min-w-0 shrink-0 items-center gap-1.5">
      {compact ? (
        <DockOverflowMenu actions={actions} leading={menuLeading} />
      ) : (
        <>
          {actions.gate ? <AutoRunGateNotice gate={actions.gate} /> : null}
          {actions.autoLogLanguage !== null ? <AutoLogStatusPill language={actions.autoLogLanguage} /> : null}
          {actions.exportCapsule ? <RunCapsuleExportButtonHost action={actions.exportCapsule} /> : null}
          {actions.share ? <ShareLinkButton onShare={actions.share.run} /> : null}
        </>
      )}
    </div>
  );
}
