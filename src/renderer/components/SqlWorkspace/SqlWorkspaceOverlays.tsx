import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SqlQueryV1 } from '../../../shared/sqlWorkspace';
import type { useSqlImport } from '../../hooks/useSqlImport';
import type { useSqlTableLifecycle } from '../../hooks/useSqlTableLifecycle';
import type { useSqlQueryTabActions } from '../../hooks/useSqlQueryTabActions';
import type { SqlWriteConfirm, useSqlRunner } from '../../hooks/useSqlRunner';
import { keepsAskedSecret } from '../../stores/sqlConnectionsStore';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import type { SqlSchemaTable } from './sqlExplorerModel';
import { SqlImportPreviewModal } from './SqlImportPreviewModal';
import { SqlPasswordPrompt, SqlWriteConfirmDialog } from './SqlConnectionDialogs';

export interface SqlWorkspaceOverlaysProps {
  sqlImport: ReturnType<typeof useSqlImport>;
  existingTableNames: ReadonlyArray<string>;
  schemaTables: ReadonlyArray<SqlSchemaTable>;
  connectionSheetElement: ReactNode;
  runnerConfirm: SqlWriteConfirm | null;
  onResolveRunnerConfirm: (name: string | null) => void;
  rowEditsConfirm: SqlWriteConfirm | null;
  onResolveRowEditsConfirm: (name: string | null) => void;
  runnerPasswordPrompt: ReturnType<typeof useSqlRunner>['passwordPrompt'];
  onSubmitRunnerPassword: (password: string) => void;
  onDismissRunnerPassword: () => void;
  catalogPasswordPrompt: ReactNode;
  tableLifecycle: ReturnType<typeof useSqlTableLifecycle>;
  closePrompt: SqlQueryV1 | undefined;
  tabActions: Pick<ReturnType<typeof useSqlQueryTabActions>, 'saveBeforeClose' | 'discard' | 'cancelClose'>;
}

export function SqlWorkspaceOverlays({
  sqlImport,
  existingTableNames,
  schemaTables,
  connectionSheetElement,
  runnerConfirm,
  onResolveRunnerConfirm,
  rowEditsConfirm,
  onResolveRowEditsConfirm,
  runnerPasswordPrompt,
  onSubmitRunnerPassword,
  onDismissRunnerPassword,
  catalogPasswordPrompt,
  tableLifecycle,
  closePrompt,
  tabActions,
}: SqlWorkspaceOverlaysProps) {
  const { t } = useTranslation();

  return (
    <>
      {sqlImport.modal !== null ? (
        <SqlImportPreviewModal
          format={sqlImport.modal.format}
          preview={sqlImport.modal.preview}
          tableName={sqlImport.modal.tableName}
          existingTableNames={sqlImport.knownTableNames ?? existingTableNames}
          replaceableTableNames={sqlImport.replaceableTableNames}
          tables={schemaTables}
          target={sqlImport.modal.target}
          replaceExisting={sqlImport.modal.replaceExisting}
          queuePosition={sqlImport.queuePosition}
          mapping={sqlImport.modal.mapping}
          csv={sqlImport.modal.csv}
          isImporting={sqlImport.isImporting}
          isPreviewing={sqlImport.isPreviewing}
          onTableNameChange={sqlImport.setTableName}
          onReplaceExistingChange={sqlImport.setReplaceExisting}
          onTargetChange={sqlImport.setTarget}
          onMappingChange={sqlImport.setMapping}
          onCsvChange={(csv) => void sqlImport.setCsv(csv)}
          onConfirm={() => void sqlImport.confirmImport()}
          onSkip={() => void sqlImport.skipImport()}
          onCancel={sqlImport.cancelImport}
        />
      ) : null}
      {connectionSheetElement}
      {runnerConfirm ? (
        <SqlWriteConfirmDialog confirm={runnerConfirm} onResolve={onResolveRunnerConfirm} />
      ) : null}
      {rowEditsConfirm ? (
        <SqlWriteConfirmDialog confirm={rowEditsConfirm} onResolve={onResolveRowEditsConfirm} />
      ) : null}
      {runnerPasswordPrompt ? (
        <SqlPasswordPrompt
          name={runnerPasswordPrompt.connectionName}
          refused={runnerPasswordPrompt.refused}
          kind={runnerPasswordPrompt.kind}
          keepsInKeychain={keepsAskedSecret(
            runnerPasswordPrompt.connectionId,
            runnerPasswordPrompt.kind
          )}
          onSubmit={onSubmitRunnerPassword}
          onCancel={onDismissRunnerPassword}
        />
      ) : null}
      {catalogPasswordPrompt}
      {tableLifecycle.dropTarget ? (
        <ConfirmDialog
          title={t(
            tableLifecycle.dropTarget.kind === 'view'
              ? 'sqlWorkspace.explorer.dropViewConfirmTitle'
              : 'sqlWorkspace.explorer.dropTableConfirmTitle',
            { name: tableLifecycle.dropTarget.name }
          )}
          body={t(
            tableLifecycle.dropTarget.kind === 'view'
              ? 'sqlWorkspace.explorer.dropViewConfirmBody'
              : 'sqlWorkspace.explorer.dropTableConfirmBody',
            { name: tableLifecycle.dropTarget.name }
          )}
          confirmLabel={t(
            tableLifecycle.dropTarget.kind === 'view'
              ? 'sqlWorkspace.explorer.dropView'
              : 'sqlWorkspace.explorer.dropTable'
          )}
          cancelLabel={t('sqlWorkspace.save.cancel')}
          testId="sql-drop-table-confirm"
          onConfirm={() => void tableLifecycle.confirmDropTable()}
          onCancel={tableLifecycle.cancelDropTable}
        />
      ) : null}
      {closePrompt ? (
        <ConfirmDialog
          title={t('sqlWorkspace.tabs.closeTitle', { name: closePrompt.name })}
          body={t('sqlWorkspace.tabs.closeBody')}
          confirmLabel={t('sqlWorkspace.tabs.discard')}
          cancelLabel={t('sqlWorkspace.save.cancel')}
          testId="sql-close-scratch"
          alternative={{
            label: t('sqlWorkspace.tabs.saveFirst'),
            onSelect: () => tabActions.saveBeforeClose(closePrompt.id),
          }}
          onConfirm={() => tabActions.discard(closePrompt.id)}
          onCancel={tabActions.cancelClose}
        />
      ) : null}
    </>
  );
}
