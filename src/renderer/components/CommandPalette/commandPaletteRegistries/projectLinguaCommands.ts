import { buildActionCommand } from '../commandPaletteModelHelpers';
import type { CommandEntry } from '../commandPaletteModelTypes';
import { useProjectStore } from '../../../stores/projectStore';

export function buildProjectLinguaSyncCommands(
  onClose: () => void,
  translate: (key: string) => string
): CommandEntry[] {
  if (useProjectStore.getState().currentProject === null) return [];
  return [
    buildActionCommand(
      'action-lingua-export-http',
      translate('commandPalette.action.exportHttpToLingua.label'),
      translate('commandPalette.action.exportHttpToLingua.description'),
      ['http', 'git', 'export', 'lingua', 'collection', 'project'],
      () => {
        onClose();
        void import('../../../runtime/projectLinguaSync').then((m) =>
          m.exportHttpToProjectLingua()
        );
      }
    ),
    buildActionCommand(
      'action-lingua-import-http',
      translate('commandPalette.action.importHttpFromLingua.label'),
      translate('commandPalette.action.importHttpFromLingua.description'),
      ['http', 'git', 'import', 'lingua', 'collection', 'project'],
      () => {
        onClose();
        void import('../../../runtime/projectLinguaSync').then((m) =>
          m.importHttpFromProjectLingua()
        );
      }
    ),
    buildActionCommand(
      'action-lingua-export-sql',
      translate('commandPalette.action.exportSqlToLingua.label'),
      translate('commandPalette.action.exportSqlToLingua.description'),
      ['sql', 'git', 'export', 'lingua', 'query', 'project'],
      () => {
        onClose();
        void import('../../../runtime/projectLinguaSync').then((m) =>
          m.exportSqlToProjectLingua()
        );
      }
    ),
    buildActionCommand(
      'action-lingua-import-sql',
      translate('commandPalette.action.importSqlFromLingua.label'),
      translate('commandPalette.action.importSqlFromLingua.description'),
      ['sql', 'git', 'import', 'lingua', 'query', 'project'],
      () => {
        onClose();
        void import('../../../runtime/projectLinguaSync').then((m) =>
          m.importSqlFromProjectLingua()
        );
      }
    ),
  ];
}
