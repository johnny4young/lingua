/**
 * Orchestration hook for importing one or more CSV / JSON / Parquet files as
 * DuckDB tables, including atomic replacement of an existing base table in `main`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_IMPORT_BYTES,
  dedupeTableName,
  detectImportFormat,
  isValidTableName,
  sanitizeTableName,
  type SqlImportFormat,
} from '../../shared/sqlWorkspace';
import {
  DEFAULT_IMPORT_CSV,
  defaultMapping,
  mappingProblem,
  type SqlImportColumnMap,
  type SqlImportCsvOptions,
  type SqlImportTarget,
} from '../../shared/sqlImportPlan';
import {
  canReplaceMainTable,
  listReplaceableMainTables,
  type SqlSchemaTable,
} from '../components/SqlWorkspace/sqlExplorerModel';
import {
  DuckDbEngineLoadError,
  duckDbErrorDetail,
  importFileAsTable,
  missingExtensionMessage,
  previewImportFile,
  type ImportPreview,
} from '../runtime/duckdbClient';
import { trackSqlTableImported, type SqlImportSource } from './sqlWorkspaceTelemetry';
import { pushErrorNotice, pushSuccessNotice } from '../utils/statusNotice';

const FORMAT_LABEL: Readonly<Record<SqlImportFormat, string>> = {
  csv: 'CSV',
  json: 'JSON',
  parquet: 'Parquet',
};

function reportImportFailure(err: unknown, format: SqlImportFormat): void {
  if (err instanceof DuckDbEngineLoadError) {
    const detail = duckDbErrorDetail(err.causeError);
    pushErrorNotice('sqlWorkspace.response.engineLoadFailedBand', {
      ...(detail ? { detail } : {}),
    });
    return;
  }
  const detail = missingExtensionMessage(err) ?? duckDbErrorDetail(err);
  pushErrorNotice('sqlWorkspace.import.errorParse', {
    values: { format: FORMAT_LABEL[format] },
    ...(detail ? { detail } : {}),
  });
}

interface SqlImportModalState {
  format: SqlImportFormat;
  fileName: string;
  preview: ImportPreview;
  tableName: string;
  bytes: Uint8Array;
  source: SqlImportSource;
  csv: SqlImportCsvOptions;
  target: { mode: 'new' } | { mode: 'existing'; table: string };
  replaceExisting: boolean;
  mapping: SqlImportColumnMap[];
}

export interface SqlImportQueuePosition {
  readonly index: number;
  readonly total: number;
}

interface UseSqlImportArgs {
  existingTableNames: ReadonlyArray<string>;
  tables?: ReadonlyArray<SqlSchemaTable>;
  beginTableMutation?: (tableName: string) => (() => void) | null;
  onCloseMutatedTable?: (tableName: string) => void;
  onImported: (table: { tableName: string; format: SqlImportFormat; created: boolean }) => void;
}

interface UseSqlImportReturn {
  modal: SqlImportModalState | null;
  queuePosition: SqlImportQueuePosition | null;
  /** Existing table names merged with tables created earlier in the active import batch. */
  knownTableNames: ReadonlyArray<string>;
  /** Unqualified base tables in `main` (including tables created earlier in the active batch). */
  replaceableTableNames: ReadonlyArray<string>;
  isPreviewing: boolean;
  isImporting: boolean;
  startImport: (file: File, source: SqlImportSource) => Promise<void>;
  startImports: (files: ReadonlyArray<File>, source: SqlImportSource) => Promise<void>;
  setTableName: (name: string) => void;
  setReplaceExisting: (replace: boolean) => void;
  setTarget: (target: SqlImportModalState['target']) => void;
  setMapping: (index: number, target: string | null) => void;
  setCsv: (csv: SqlImportCsvOptions) => Promise<void>;
  confirmImport: () => Promise<void>;
  skipImport: () => Promise<void>;
  cancelImport: () => void;
}

function planTarget(
  modal: SqlImportModalState,
  tables: ReadonlyArray<SqlSchemaTable>,
  replaceableNames: ReadonlyArray<string>
): SqlImportTarget | null {
  if (modal.target.mode === 'new') {
    const trimmed = modal.tableName.trim();
    if (modal.replaceExisting && canReplaceMainTable(trimmed, replaceableNames)) {
      return { mode: 'replace', table: trimmed };
    }
    return { mode: 'new', table: trimmed };
  }
  const chosen = modal.target.table;
  const table = tables.find((candidate) => candidate.name === chosen);
  if (!table) return null;
  return {
    mode: 'existing',
    table: table.sqlName ?? table.name,
    ...(table.schemaName ? { schema: table.schemaName } : {}),
    columns: table.columns ?? [],
    ...(table.copiedFrom !== undefined ? { clearCopiedComment: true } : {}),
  };
}

export function useSqlImport({
  existingTableNames,
  tables = [],
  beginTableMutation,
  onCloseMutatedTable,
  onImported,
}: UseSqlImportArgs): UseSqlImportReturn {
  const [modal, setModal] = useState<SqlImportModalState | null>(null);
  const [queuePosition, setQueuePosition] = useState<SqlImportQueuePosition | null>(null);
  const [batchCreatedNames, setBatchCreatedNames] = useState<ReadonlyArray<string>>([]);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isImporting, setIsImporting] = useState(false);

  const existingNamesRef = useRef(existingTableNames);
  const tablesRef = useRef(tables);
  useEffect(() => {
    existingNamesRef.current = existingTableNames;
    tablesRef.current = tables;
  }, [existingTableNames, tables]);

  const runIdRef = useRef(0);
  const csvSeqRef = useRef(0);
  const importingRef = useRef(false);
  const queueRef = useRef<Array<{ file: File; source: SqlImportSource }>>([]);
  const batchTotalRef = useRef(0);
  const batchIndexRef = useRef(0);
  const batchCreatedNamesRef = useRef<string[]>([]);

  const knownTableNames = useMemo(
    () => [...new Set([...existingTableNames, ...batchCreatedNames])],
    [batchCreatedNames, existingTableNames]
  );

  const replaceableTableNames = useMemo(
    () => listReplaceableMainTables(tables, batchCreatedNames),
    [batchCreatedNames, tables]
  );

  const resetQueue = useCallback(() => {
    queueRef.current = [];
    batchTotalRef.current = 0;
    batchIndexRef.current = 0;
    batchCreatedNamesRef.current = [];
    setBatchCreatedNames([]);
    setQueuePosition(null);
  }, []);

  const openSinglePreview = useCallback(
    async (file: File, source: SqlImportSource, runId: number): Promise<'opened' | 'skipped' | 'aborted'> => {
      if (runId !== runIdRef.current) return 'aborted';
      const format = detectImportFormat(file.name, file.type);
      if (format === null) {
        pushErrorNotice('sqlWorkspace.import.errorUnsupported');
        return 'skipped';
      }
      if (file.size > MAX_IMPORT_BYTES) {
        pushErrorNotice('sqlWorkspace.import.errorTooLarge', {
          values: { limit: Math.floor(MAX_IMPORT_BYTES / (1024 * 1024)) },
        });
        return 'skipped';
      }
      if (file.size === 0) {
        pushErrorNotice('sqlWorkspace.import.errorEmpty');
        return 'skipped';
      }

      setIsPreviewing(true);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch {
        if (runId === runIdRef.current) {
          setIsPreviewing(false);
          pushErrorNotice('sqlWorkspace.import.errorRead');
        }
        return runId === runIdRef.current ? 'skipped' : 'aborted';
      }
      if (runId !== runIdRef.current) {
        return 'aborted';
      }

      try {
        const preview = await previewImportFile({
          fileName: file.name,
          format,
          bytes,
        });
        if (runId !== runIdRef.current) return 'aborted';
        const knownNames = [
          ...new Set([...existingNamesRef.current, ...batchCreatedNamesRef.current]),
        ];
        const suggested = dedupeTableName(sanitizeTableName(file.name), knownNames);
        setModal({
          format,
          fileName: file.name,
          preview,
          tableName: suggested,
          bytes,
          source,
          csv: DEFAULT_IMPORT_CSV,
          target: { mode: 'new' },
          replaceExisting: false,
          mapping: defaultMapping(preview.columns, { mode: 'new', table: suggested }),
        });
        return 'opened';
      } catch (err) {
        if (runId !== runIdRef.current) return 'aborted';
        reportImportFailure(err, format);
        return 'skipped';
      } finally {
        if (runId === runIdRef.current) setIsPreviewing(false);
      }
    },
    []
  );

  const advanceQueue = useCallback(
    async (runId: number) => {
      while (runId === runIdRef.current && queueRef.current.length > 0) {
        const next = queueRef.current.shift()!;
        batchIndexRef.current += 1;
        const total = batchTotalRef.current;
        setQueuePosition(total > 1 ? { index: batchIndexRef.current, total } : null);
        const status = await openSinglePreview(next.file, next.source, runId);
        if (status === 'opened' || status === 'aborted') return;
      }
      if (runId === runIdRef.current) resetQueue();
    },
    [openSinglePreview, resetQueue]
  );

  const startImports = useCallback(
    async (files: ReadonlyArray<File>, source: SqlImportSource) => {
      if (files.length === 0 || importingRef.current) return;
      runIdRef.current += 1;
      const runId = runIdRef.current;
      queueRef.current = files.map((file) => ({ file, source }));
      batchTotalRef.current = files.length;
      batchIndexRef.current = 0;
      batchCreatedNamesRef.current = [];
      setBatchCreatedNames([]);
      setModal(null);
      await advanceQueue(runId);
    },
    [advanceQueue]
  );

  const startImport = useCallback(
    async (file: File, source: SqlImportSource) => {
      await startImports([file], source);
    },
    [startImports]
  );

  const setTableName = useCallback((name: string) => {
    setModal((prev) => (prev === null ? prev : { ...prev, tableName: name, replaceExisting: false }));
  }, []);

  const setReplaceExisting = useCallback((replace: boolean) => {
    setModal((prev) => (prev === null ? prev : { ...prev, replaceExisting: replace }));
  }, []);

  const setTarget = useCallback(
    (target: SqlImportModalState['target']) => {
      setModal((prev) => {
        if (prev === null) return prev;
        const next = { ...prev, target, replaceExisting: false };
        const replaceable = listReplaceableMainTables(tablesRef.current, batchCreatedNamesRef.current);
        const plan = planTarget(next, tablesRef.current, replaceable);
        return { ...next, mapping: plan ? defaultMapping(prev.preview.columns, plan) : prev.mapping };
      });
    },
    []
  );

  const setMapping = useCallback((index: number, target: string | null) => {
    setModal((prev) =>
      prev === null
        ? prev
        : { ...prev, mapping: prev.mapping.map((entry, i) => (i === index ? { ...entry, target } : entry)) }
    );
  }, []);

  const setCsv = useCallback(
    async (csv: SqlImportCsvOptions) => {
      const current = modal;
      if (current === null || current.format !== 'csv' || importingRef.current) return;
      const runId = runIdRef.current;
      csvSeqRef.current += 1;
      const seq = csvSeqRef.current;
      setIsPreviewing(true);
      try {
        const preview = await previewImportFile({
          fileName: current.fileName,
          format: 'csv',
          bytes: current.bytes,
          csv,
        });
        if (runId !== runIdRef.current || seq !== csvSeqRef.current) return;
        setModal((prev) => {
          if (prev === null) return prev;
          const next = { ...prev, csv, preview };
          const replaceable = listReplaceableMainTables(tablesRef.current, batchCreatedNamesRef.current);
          const plan = planTarget(next, tablesRef.current, replaceable);
          return { ...next, mapping: plan ? defaultMapping(preview.columns, plan) : next.mapping };
        });
      } catch (err) {
        if (runId === runIdRef.current && seq === csvSeqRef.current) {
          reportImportFailure(err, 'csv');
        }
      } finally {
        if (runId === runIdRef.current && seq === csvSeqRef.current) setIsPreviewing(false);
      }
    },
    [modal]
  );

  const cancelImport = useCallback(() => {
    if (importingRef.current) return;
    runIdRef.current += 1;
    csvSeqRef.current += 1;
    setIsPreviewing(false);
    resetQueue();
    setModal(null);
  }, [resetQueue]);

  const skipImport = useCallback(async () => {
    if (importingRef.current) return;
    runIdRef.current += 1;
    csvSeqRef.current += 1;
    const runId = runIdRef.current;
    if (queueRef.current.length === 0) {
      setIsPreviewing(false);
      resetQueue();
      setModal(null);
      return;
    }
    setIsPreviewing(false);
    setModal(null);
    await advanceQueue(runId);
  }, [advanceQueue, resetQueue]);

  const confirmImport = useCallback(async () => {
    const current = modal;
    if (current === null || importingRef.current) return;
    const runId = runIdRef.current;
    const tableName = current.tableName.trim();
    const knownNames = [
      ...new Set([...existingTableNames, ...batchCreatedNamesRef.current]),
    ];
    const replaceable = listReplaceableMainTables(tables, batchCreatedNamesRef.current);
    if (current.target.mode === 'new') {
      const tableNameTaken = knownNames.some(
        (existing) => existing.toLowerCase() === tableName.toLowerCase()
      );
      const replacing =
        tableNameTaken &&
        current.replaceExisting &&
        canReplaceMainTable(tableName, replaceable);
      if (!isValidTableName(tableName) || (tableNameTaken && !replacing)) {
        pushErrorNotice(
          tableNameTaken ? 'sqlWorkspace.import.nameTaken' : 'sqlWorkspace.import.invalidName'
        );
        return;
      }
    }
    const target = planTarget(current, tables, replaceable);
    if (target === null || mappingProblem(current.mapping) !== null) {
      pushErrorNotice('sqlWorkspace.import.mappingInvalid');
      return;
    }
    const mutatedDisplayName =
      target.mode === 'replace'
        ? tableName
        : target.mode === 'existing' && current.target.mode === 'existing'
          ? current.target.table
          : null;
    const releaseMutation =
      mutatedDisplayName && beginTableMutation ? beginTableMutation(mutatedDisplayName) : undefined;
    if (mutatedDisplayName && beginTableMutation && !releaseMutation) {
      return;
    }
    const reportedTableName =
      target.mode === 'existing' && current.target.mode === 'existing'
        ? current.target.table
        : tableName;
    importingRef.current = true;
    setIsImporting(true);
    let succeeded = false;
    try {
      const result = await importFileAsTable({
        fileName: current.fileName,
        tableName,
        format: current.format,
        bytes: current.bytes,
        csv: current.csv,
        target,
        mapping: current.mapping,
      });
      const finalDisplayName =
        target.mode === 'existing' && current.target.mode === 'existing'
          ? current.target.table
          : result.table;
      if (target.mode === 'new' || target.mode === 'replace') {
        batchCreatedNamesRef.current = [...batchCreatedNamesRef.current, result.table];
        setBatchCreatedNames(batchCreatedNamesRef.current);
      }
      setModal(null);
      trackSqlTableImported(current.format, current.source);
      pushSuccessNotice(
        target.mode === 'new'
          ? 'sqlWorkspace.import.success'
          : target.mode === 'replace'
            ? 'sqlWorkspace.import.successReplaced'
            : 'sqlWorkspace.import.successInto',
        {
          values: { name: finalDisplayName, count: result.rowCount },
        }
      );
      if (mutatedDisplayName) onCloseMutatedTable?.(mutatedDisplayName);
      onImported({
        tableName: finalDisplayName,
        format: current.format,
        created: target.mode === 'new' || target.mode === 'replace',
      });
      succeeded = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? '');
      if (target.mode === 'existing' && !(err instanceof DuckDbEngineLoadError)) {
        const detail = duckDbErrorDetail(err);
        pushErrorNotice('sqlWorkspace.import.errorInsert', {
          values: { name: reportedTableName },
          ...(detail ? { detail } : {}),
        });
        return;
      }
      if (/already exists/i.test(message)) {
        pushErrorNotice('sqlWorkspace.import.nameTaken');
      } else {
        reportImportFailure(err, current.format);
      }
    } finally {
      releaseMutation?.();
      importingRef.current = false;
      setIsImporting(false);
    }
    if (succeeded) {
      if (runId === runIdRef.current && queueRef.current.length > 0) {
        await advanceQueue(runId);
      } else if (runId === runIdRef.current) {
        resetQueue();
      }
    }
  }, [advanceQueue, beginTableMutation, existingTableNames, modal, onCloseMutatedTable, onImported, resetQueue, tables]);

  return {
    modal,
    queuePosition,
    knownTableNames,
    replaceableTableNames,
    isPreviewing,
    isImporting,
    startImport,
    startImports,
    setTableName,
    setReplaceExisting,
    setTarget,
    setMapping,
    setCsv,
    confirmImport,
    skipImport,
    cancelImport,
  };
}
