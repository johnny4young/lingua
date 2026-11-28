import { Check, Package, PauseCircle, Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../i18n/runMeterCatalog';
import type { DockActions } from '../../hooks/useDockActions';
import { ICON_GLYPH } from '../ui/iconScale';
import { OverflowMenu, type OverflowMenuItem } from '../ui/OverflowMenu';

/** The dock row's notices and run actions, after the shown tab's own `leading` rows, in one menu for docks too narrow to show them inline. */
export function DockOverflowMenu({ actions, leading = [] }: { actions: DockActions; leading?: readonly OverflowMenuItem[] }) {
  const { t } = useTranslation();
  const { gate, autoLogLanguage, exportCapsule, share } = actions;

  const rows: OverflowMenuItem[] = [...leading];
  if (gate) {
    rows.push({ id: 'gate', icon: <PauseCircle size={ICON_GLYPH.md} />, label: gate.title, title: gate.description, tone: 'warning' });
  }
  if (autoLogLanguage !== null) {
    rows.push({
      id: 'auto-log',
      icon: <Check size={ICON_GLYPH.md} />,
      label: t('autoLog.statusPill.shortLabel'),
      checked: true,
      title: t('autoLog.statusPill.tooltip', { language: autoLogLanguage }),
    });
  }
  if (exportCapsule) {
    rows.push({
      id: 'export-capsule',
      icon: <Package size={ICON_GLYPH.md} />,
      label: t('results.actions.exportCapsule.aria'),
      title: t(exportCapsule.richOutputs ? 'results.actions.exportCapsule.proBadge' : 'results.actions.exportCapsule.tooltip'),
      run: () => void exportCapsule.run(),
    });
  }
  if (share) {
    rows.push({ id: 'share', icon: <Share2 size={ICON_GLYPH.md} />, label: t('share.button.aria'), run: share.run });
  }
  if (rows.length === 0) return null;
  return (
    <>
      {/* Unmounting the menu with its last row drops its open state. */}
      <OverflowMenu
        label={t('bottomPanel.actions.more')}
        items={rows}
        testId="dock-more"
        attention={Boolean(gate)}
        tooltipSide="bottom"
      />
      {gate ? (
        <span
          role="status"
          aria-live="polite"
          data-testid="auto-run-gate-notice"
          data-gate-variant={gate.variant}
          className="sr-only"
        >
          {gate.title}
        </span>
      ) : null}
    </>
  );
}
