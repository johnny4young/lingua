import i18next, { type TFunction } from 'i18next';
import { SqlLocalCallError } from './duckdbNativeEngine';
import '../i18n/sqlLocalEngineCatalog';

export const isDatabaseBusyError = (error: unknown): boolean =>
  error instanceof SqlLocalCallError && error.code === 'database-busy';

/** What to do about a busy saved database, naming the Settings controls by their labels. */
export const sqlDatabaseBusyHint = (t: TFunction): string =>
  t('sqlWorkspace.databaseBusy.hint', {
    persist: t('settings.editor.sqlWorkspace.persistTables.label'),
    reconnect: t('settings.editor.sqlWorkspace.persistTables.reconnect'),
  });

/** One text for the surfaces that show only an error message, such as a notebook cell. */
export const sqlDatabaseBusyText = (): string =>
  `${i18next.t('sqlWorkspace.databaseBusy.message')} ${sqlDatabaseBusyHint(i18next.t)}`;
