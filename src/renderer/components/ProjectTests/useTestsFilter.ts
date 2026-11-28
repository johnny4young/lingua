import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { OverflowMenuItem } from '../ui/OverflowMenu';
import { useProjectStore } from '../../stores/projectStore';
import { isCurrentFailure, PROJECT_TEST_FILTERS, useProjectTestStore } from '../../stores/projectTestStore';

/**
 * The All / Failed only filter of the open project's tests; null until a run reports cases, or while
 * `enabled` is off. Its copy comes with the Tests chunks, which are on screen whenever it shows.
 */
export function useTestsFilter(enabled: boolean) {
  const rootId = useProjectStore(state => (enabled ? (state.currentProject?.rootId ?? null) : null));
  const bound = useProjectTestStore(
    state => rootId !== null && state.rootId === rootId && state.detection !== null && state.detection.kind !== 'none'
  );
  const cases = useProjectTestStore(state => (bound ? state.cases : null));
  const filter = useProjectTestStore(state => state.filter);
  const setFilter = useProjectTestStore(state => state.setFilter);
  const failed = useMemo(() => cases?.filter(isCurrentFailure).length ?? 0, [cases]);
  if (!bound || !cases || cases.length === 0) return null;
  return { filter, setFilter, counts: { all: cases.length, failed } };
}

const NO_ROWS: readonly OverflowMenuItem[] = [];

/** The filter as radio rows for a compact dock's ⋯ menu. */
export function useTestsFilterMenuRows(enabled: boolean): readonly OverflowMenuItem[] {
  const { t } = useTranslation();
  const testsFilter = useTestsFilter(enabled);
  if (!testsFilter) return NO_ROWS;
  return PROJECT_TEST_FILTERS.map(option => ({
    id: `tests-filter-${option}`,
    label: t(`projectTests.filter.${option}`),
    meta: String(testsFilter.counts[option]),
    radio: true,
    checked: testsFilter.filter === option,
    run: () => testsFilter.setFilter(option),
  }));
}
