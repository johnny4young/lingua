import i18next from 'i18next';
import type { DeveloperUtilityId } from '../../data/developerUtilityCatalog';
import { currentShortcutDisplayPlatform, formatShortcutCombo } from '../../data/keyboardShortcuts';
import { Kbd } from '../ui/chrome';
import { UTILITY_ICON } from './utilityIcons';

export interface InsertedNoteProps {
  readonly utilityId: DeveloperUtilityId;
  readonly tool: string;
}

export function InsertedNote({ utilityId, tool }: InsertedNoteProps) {
  const Icon = UTILITY_ICON[utilityId];
  return (
    <div role="status" className="inserted-note-body">
      <Icon size={12} strokeWidth={1.6} aria-hidden="true" />
      <span>{i18next.t('utilityHandoff.inserted', { tool })}</span>
      <span aria-hidden="true" className="inserted-note-dot">
        ·
      </span>
      <Kbd>{formatShortcutCombo({ tokens: ['Mod', 'z'] }, currentShortcutDisplayPlatform())}</Kbd>
      <span>{i18next.t('utilityHandoff.undo')}</span>
    </div>
  );
}
