/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { useRendererRecoveryNotice } from '@/hooks/useRendererRecoveryNotice';
import { useSqlSessionResetNotice } from '@/hooks/useSqlSessionResetNotice';
import { useUIStore } from '@/stores/uiStore';

function Harness() {
  useSqlSessionResetNotice();
  return null;
}

function CombinedHarness() {
  useRendererRecoveryNotice();
  useSqlSessionResetNotice();
  return null;
}

describe('useSqlSessionResetNotice', () => {
  const consumeSessionResetNotice = vi.fn();
  const consumeRendererRecovery = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        consumeRendererRecovery,
        db: {
          consumeSessionResetNotice,
        },
      },
    });
  });

  afterEach(() => {
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
  });

  it('pushes a sticky warning notice when an open transaction was rolled back', async () => {
    consumeSessionResetNotice.mockResolvedValueOnce({
      rolledBack: ['orders-dev'],
      unknown: [],
      restarted: [],
    });

    render(<Harness />);

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'startup.sqlSessionReset.rolledBack'
      );
    });
    const notice = useUIStore.getState().statusNotice!;
    expect(notice.tone).toBe('warning');
    expect(notice.sticky).toBe(true);
    expect(notice.values).toEqual({ count: 1, names: 'orders-dev' });
    expect(useUIStore.getState().statusNoticeQueue).toEqual([]);
  });

  it('pushes a sticky warning notice when transaction state on disconnect was unknown', async () => {
    consumeSessionResetNotice.mockResolvedValueOnce({
      rolledBack: [],
      unknown: ['analytics-duckdb', 'staging-pg'],
      restarted: [],
    });

    render(<Harness />);

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'startup.sqlSessionReset.unknown'
      );
    });
    const notice = useUIStore.getState().statusNotice!;
    expect(notice.tone).toBe('warning');
    expect(notice.sticky).toBe(true);
    expect(notice.values).toEqual({ count: 2, names: 'analytics-duckdb, staging-pg' });
  });

  it('pushes a non-sticky info notice when a clean session was restarted', async () => {
    consumeSessionResetNotice.mockResolvedValueOnce({
      rolledBack: [],
      unknown: [],
      restarted: ['reporting-pg'],
    });

    render(<Harness />);

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'startup.sqlSessionReset.restarted'
      );
    });
    const notice = useUIStore.getState().statusNotice!;
    expect(notice.tone).toBe('info');
    expect(notice.sticky).toBe(false);
    expect(notice.values).toEqual({ count: 1, names: 'reporting-pg' });
  });

  it('orders multi-bucket notices as rolledBack visible, then unknown, then restarted', async () => {
    consumeSessionResetNotice.mockResolvedValueOnce({
      rolledBack: ['orders-pg'],
      unknown: ['analytics-duckdb'],
      restarted: ['clean-sqlite'],
    });

    render(<Harness />);

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'startup.sqlSessionReset.rolledBack'
      );
    });
    const { statusNotice, statusNoticeQueue } = useUIStore.getState();
    expect(statusNotice).toMatchObject({
      tone: 'warning',
      sticky: true,
      messageKey: 'startup.sqlSessionReset.rolledBack',
      values: { count: 1, names: 'orders-pg' },
    });
    expect(statusNoticeQueue.map((entry) => entry.messageKey)).toEqual([
      'startup.sqlSessionReset.unknown',
      'startup.sqlSessionReset.restarted',
    ]);
  });

  it('does nothing when no session reset notice is pending', async () => {
    consumeSessionResetNotice.mockResolvedValueOnce(null);

    render(<Harness />);

    await waitFor(() => expect(consumeSessionResetNotice).toHaveBeenCalledTimes(1));
    expect(useUIStore.getState().statusNotice).toBeNull();
    expect(useUIStore.getState().statusNoticeQueue).toEqual([]);
  });

  it('coexists with renderer crash recovery notice in the status notice queue', async () => {
    consumeRendererRecovery.mockResolvedValueOnce({ reason: 'crashed', crashedAt: 12345 });
    consumeSessionResetNotice.mockResolvedValueOnce({
      rolledBack: ['orders-pg'],
      unknown: [],
      restarted: [],
    });

    render(<CombinedHarness />);

    await waitFor(() => {
      const { statusNotice, statusNoticeQueue } = useUIStore.getState();
      const keys = [
        statusNotice?.messageKey,
        ...statusNoticeQueue.map((entry) => entry.messageKey),
      ].filter(Boolean);
      expect(keys).toHaveLength(2);
    });
    const { statusNotice, statusNoticeQueue } = useUIStore.getState();
    const keys = [statusNotice?.messageKey, ...statusNoticeQueue.map((entry) => entry.messageKey)];
    expect(keys).toContain('startup.rendererRecovered.crashed');
    expect(keys).toContain('startup.sqlSessionReset.rolledBack');
  });
});
