import { buildActionCommand } from '../commandPaletteModelHelpers';
import { IDENTITY_THEME_COMMAND_ID } from '../commandPaletteGroups';
import type { CommandEntry, CommandPaletteRegistry } from '../commandPaletteModelTypes';
import { useProjectStore } from '../../../stores/projectStore';

export const buildApplicationCommands: CommandPaletteRegistry = ({ args, translate }) => {
  const {
    updateStatus,
    onClose,
    onOpenSettings,
    onOpenWhatsNew,
    onStartGuidedTour,
    checkForUpdates,
    restartToApply,
    onOpenProjectSearch,
    onOpenProjectReplace,
    onOpenHttpWorkspace,
    onOpenSqlWorkspace,
    onOpenGoToSymbol,
    identityThemeTarget,
    onSwitchIdentityTheme,
  } = args;

  const restartDescription = translate(
    updateStatus === 'downloaded'
      ? 'commandPalette.action.restartUpdate.descriptionReady'
      : 'commandPalette.action.restartUpdate.descriptionPending'
  );

  const commands: CommandEntry[] = [
    buildActionCommand(
      'action-about',
      translate('commandPalette.action.about.label'),
      translate('commandPalette.action.about.description'),
      ['about', 'lingua', 'version', 'license', 'github'],
      () => {
        onClose();
        onOpenSettings();
      }
    ),
    buildActionCommand(
      'action-whats-new',
      translate('commandPalette.action.whatsNew.label'),
      translate('commandPalette.action.whatsNew.description'),
      ['whats new', 'release notes', 'changelog', 'updates'],
      () => {
        onClose();
        onOpenWhatsNew();
      }
    ),
    buildActionCommand(
      'action-guided-tour',
      translate('commandPalette.action.guidedTour.label'),
      translate('commandPalette.action.guidedTour.description'),
      ['tour', 'guided', 'onboarding', 'help'],
      () => {
        onClose();
        onStartGuidedTour();
      }
    ),
    buildActionCommand(
      'action-settings',
      translate('commandPalette.action.settings.label'),
      translate('commandPalette.action.settings.description'),
      ['settings', 'preferences', 'theme', 'font'],
      () => {
        onClose();
        onOpenSettings();
      }
    ),
    buildActionCommand(
      'action-check-updates',
      translate('commandPalette.action.checkUpdates.label'),
      translate('commandPalette.action.checkUpdates.description'),
      ['updates', 'update', 'release', 'version'],
      () => {
        onClose();
        onOpenSettings();
        void checkForUpdates();
      }
    ),
    buildActionCommand(
      'action-restart-update',
      translate('commandPalette.action.restartUpdate.label'),
      restartDescription,
      ['updates', 'restart', 'apply', 'install'],
      () => {
        void restartToApply();
        onClose();
      }
    ),
  ];

  if (identityThemeTarget && onSwitchIdentityTheme) {
    commands.push(
      buildActionCommand(
        IDENTITY_THEME_COMMAND_ID,
        translate(
          identityThemeTarget === 'paper' ? 'start.palette.themePaper' : 'start.palette.themeInk'
        ),
        '',
        ['theme', 'ink', 'paper', 'dark', 'light', 'appearance', 'tema', 'claro', 'oscuro'],
        () => {
          onClose();
          onSwitchIdentityTheme();
        }
      )
    );
  }

  if (onOpenProjectSearch) {
    commands.push(
      buildActionCommand(
        'action-project-search',
        translate('commandPalette.action.projectSearch.label'),
        translate('commandPalette.action.projectSearch.description'),
        ['search', 'find', 'in files', 'grep', 'text'],
        () => {
          onClose();
          onOpenProjectSearch();
        }
      )
    );
  }

  // Replace in files. Mirrors the projectSearch
  // entry so users with VSCode muscle memory find both Find AND
  // Replace via the palette without leaving Lingua.
  if (onOpenProjectReplace) {
    commands.push(
      buildActionCommand(
        'action-project-replace',
        translate('commandPalette.action.projectReplace.label'),
        translate('commandPalette.action.projectReplace.description'),
        ['replace', 'substitute', 'rename', 'find', 'project'],
        () => {
          onClose();
          onOpenProjectReplace();
        }
      )
    );
  }

  // Open the full-screen HTTP workspace tab
  // (it moved out of the dock). Surface aliases pick up the
  // common "fetch / api / rest / request" mental model.
  if (onOpenHttpWorkspace) {
    commands.push(
      buildActionCommand(
        'action-open-http-workspace',
        translate('commandPalette.action.openHttpWorkspace.label'),
        translate('commandPalette.action.openHttpWorkspace.description'),
        ['http', 'request', 'fetch', 'api', 'rest', 'workspace'],
        () => {
          onClose();
          onOpenHttpWorkspace();
        }
      )
    );
  }

  // Open the full-screen SQL workspace tab
  // (it moved out of the dock). Surface aliases pick up the
  // common "sql / query / duckdb / table" mental model. Mirror of
  // `action-open-http-workspace`.
  if (onOpenSqlWorkspace) {
    commands.push(
      buildActionCommand(
        'action-open-sql-workspace',
        translate('commandPalette.action.openSqlWorkspace.label'),
        translate('commandPalette.action.openSqlWorkspace.description'),
        ['sql', 'query', 'duckdb', 'table', 'database', 'workspace'],
        () => {
          onClose();
          onOpenSqlWorkspace();
        }
      )
    );
  }

  if (onOpenGoToSymbol) {
    commands.push(
      buildActionCommand(
        'action-go-to-symbol',
        translate('commandPalette.action.goToSymbol.label'),
        translate('commandPalette.action.goToSymbol.description'),
        ['symbol', 'outline', 'function', 'class', 'method', 'navigate'],
        () => {
          onClose();
          onOpenGoToSymbol();
        }
      )
    );
  }

  if (useProjectStore.getState().currentProject !== null) {
    commands.push(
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
      )
    );
  }

  return commands;
};
