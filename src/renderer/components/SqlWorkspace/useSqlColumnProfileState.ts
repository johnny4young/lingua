import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { repeatedColumnNames, type SqlColumnMetadata, type SqlResponseV1 } from '../../../shared/sqlWorkspace';
import {
  buildColumnProfileQuery,
  type SqlColumnProfileOutcome,
} from '../../runtime/sqlColumnProfile';

export interface UseSqlColumnProfileStateOptions {
  response: SqlResponseV1 | null;
  responseKey: string | null;
  /** A new run started: the profile stops so it does not compete with it for DuckDB. */
  isExecuting: boolean;
  selectedResponseIndex: number;
  onProfileQuery:
    | ((
        query: string,
        signal?: AbortSignal,
        columns?: ReadonlyArray<SqlColumnMetadata>
      ) => Promise<SqlColumnProfileOutcome>)
    | undefined;
  profileQuerySource: string | undefined;
}

export interface SqlVisibleColumnProfile {
  responseKey: string;
  outcome: SqlColumnProfileOutcome | null;
}

/**
 * Owns the Local DuckDB column-profile lifecycle for one SQL response:
 * eligibility gating, `AbortController` cancellation, and automatic teardown
 * when switching tabs, receiving a newer response, or unmounting.
 */
export function useSqlColumnProfileState({
  response,
  responseKey,
  isExecuting,
  selectedResponseIndex,
  onProfileQuery,
  profileQuerySource,
}: UseSqlColumnProfileStateOptions) {
  const profileRequestIdRef = useRef(0);
  const profileAbortRef = useRef<{
    requestId: number;
    responseKey: string;
    querySource: string;
    controller: AbortController;
  } | null>(null);
  const [profileState, setProfileState] = useState<SqlVisibleColumnProfile | null>(null);

  const visibleProfile =
    responseKey !== null && profileState?.responseKey === responseKey ? profileState : null;

  const responseColumns = response?.columns;

  // Memoized: stripping literals and comments walks the whole source on every keystroke otherwise.
  const isProfileableSource = useMemo(
    () =>
      profileQuerySource !== undefined &&
      buildColumnProfileQuery(profileQuerySource, responseColumns) !== null,
    [profileQuerySource, responseColumns]
  );
  // The profile re-runs the source on Local DuckDB, so a saved connection's result has none.
  const canProfile =
    response !== null &&
    response.status === 'success' &&
    response.engine === undefined &&
    selectedResponseIndex === 0 &&
    onProfileQuery !== undefined &&
    isProfileableSource;

  useEffect(() => {
    const active = profileAbortRef.current;
    if (
      active &&
      (isExecuting ||
        active.responseKey !== responseKey ||
        !canProfile ||
        active.querySource !== profileQuerySource)
    ) {
      profileRequestIdRef.current += 1;
      profileAbortRef.current = null;
      active.controller.abort();
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setProfileState((prev) => (prev?.responseKey === active.responseKey ? null : prev));
    }
  }, [canProfile, isExecuting, profileQuerySource, responseKey]);

  useEffect(
    () => () => {
      if (profileAbortRef.current !== null) {
        profileRequestIdRef.current += 1;
        profileAbortRef.current.controller.abort();
        profileAbortRef.current = null;
      }
    },
    []
  );

  const cancelProfile = useCallback(() => {
    const active = profileAbortRef.current;
    if (!active) return;
    profileRequestIdRef.current += 1;
    profileAbortRef.current = null;
    active.controller.abort();
    setProfileState({ responseKey: active.responseKey, outcome: { status: 'cancelled' } });
  }, []);

  const dismissActiveProfile = useCallback(() => {
    const active = profileAbortRef.current;
    if (!active) return;
    profileRequestIdRef.current += 1;
    profileAbortRef.current = null;
    active.controller.abort();
    setProfileState(null);
  }, []);

  const runProfile = useCallback(async () => {
    if (!canProfile || profileQuerySource === undefined || !onProfileQuery || responseKey === null) {
      return;
    }
    profileAbortRef.current?.controller.abort();
    const requestId = profileRequestIdRef.current + 1;
    profileRequestIdRef.current = requestId;
    const controller = new AbortController();
    profileAbortRef.current = {
      requestId,
      responseKey,
      querySource: profileQuerySource,
      controller,
    };
    setProfileState({ responseKey, outcome: null });
    let outcome: SqlColumnProfileOutcome;
    try {
      outcome =
        responseColumns && repeatedColumnNames(responseColumns).size > 0
          ? await onProfileQuery(profileQuerySource, controller.signal, responseColumns)
          : await onProfileQuery(profileQuerySource, controller.signal);
    } catch (error) {
      outcome = controller.signal.aborted
        ? { status: 'cancelled' }
        : {
            status: 'sql-error',
            errorMessage: error instanceof Error ? error.message : String(error),
          };
    } finally {
      if (profileAbortRef.current?.requestId === requestId) {
        profileAbortRef.current = null;
      }
    }
    if (controller.signal.aborted && outcome.status !== 'cancelled') {
      outcome = { status: 'cancelled' };
    }
    if (profileRequestIdRef.current === requestId) setProfileState({ responseKey, outcome });
  }, [canProfile, onProfileQuery, profileQuerySource, responseColumns, responseKey]);

  return {
    canProfile,
    visibleProfile,
    runProfile,
    cancelProfile,
    dismissActiveProfile,
  };
}
