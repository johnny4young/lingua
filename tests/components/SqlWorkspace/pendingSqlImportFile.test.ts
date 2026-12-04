import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  requestSqlImportFile,
  requestSqlImportFiles,
  useSqlImportFileRequest,
  type SqlImportFileBlock,
} from '@/components/SqlWorkspace/pendingSqlSample';

const pushInfoNotice = vi.hoisted(() => vi.fn());

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushInfoNotice,
}));

function csv(name: string): File {
  return new File(['a,b\n1,2\n'], name, { type: 'text/csv' });
}

beforeEach(() => {
  pushInfoNotice.mockClear();
});

describe('useSqlImportFileRequest', () => {
  it('tells the user when a window drop overflows the import queue', () => {
    const apply = vi.fn();
    const applyBatch = vi.fn();
    renderHook(() => useSqlImportFileRequest(apply, null, true, applyBatch));

    requestSqlImportFiles(Array.from({ length: 23 }, (_, i) => csv(`f${i}.csv`)));

    expect(applyBatch.mock.calls[0]?.[0]).toHaveLength(20);
    expect(pushInfoNotice).toHaveBeenCalledWith('universalDrop.sqlImportQueueFull', {
      values: { limit: 20, count: 3 },
    });
  });

  it('reports only the busy notice when an overflowing drop is refused', () => {
    const apply = vi.fn();
    renderHook(() => useSqlImportFileRequest(apply, 'busy', true, vi.fn()));

    requestSqlImportFiles(Array.from({ length: 23 }, (_, i) => csv(`b${i}.csv`)));

    expect(pushInfoNotice).toHaveBeenCalledOnce();
    expect(pushInfoNotice).toHaveBeenCalledWith('universalDrop.sqlImportBusy', {
      values: { name: 'b0.csv' },
    });
  });

  it('hands a window drop to the import when the panel is idle', () => {
    const apply = vi.fn();
    renderHook(() => useSqlImportFileRequest(apply, null));

    const file = csv('first.csv');
    requestSqlImportFile(file);

    expect(apply).toHaveBeenCalledWith(file);
    expect(pushInfoNotice).not.toHaveBeenCalled();
  });

  it.each<[SqlImportFileBlock, string]>([
    ['busy', 'universalDrop.sqlImportBusy'],
    ['remote', 'universalDrop.sqlImportRemote'],
  ])('ignores a drop while %s and tells the user', (blocked, key) => {
    const apply = vi.fn();
    const { rerender } = renderHook(
      ({ gate }: { gate: SqlImportFileBlock | null }) => useSqlImportFileRequest(apply, gate),
      { initialProps: { gate: blocked as SqlImportFileBlock | null } }
    );

    requestSqlImportFile(csv('second.csv'));

    expect(apply).not.toHaveBeenCalled();
    expect(pushInfoNotice).toHaveBeenCalledWith(key, { values: { name: 'second.csv' } });

    // The ignored file must not replay once the gate opens.
    rerender({ gate: null });
    expect(apply).not.toHaveBeenCalled();
  });

  it('holds a dropped file until the remote connection catalog settles before deciding', () => {
    const apply = vi.fn();
    requestSqlImportFile(csv('cold.csv'));

    const { rerender } = renderHook(
      ({ gate, ready }: { gate: SqlImportFileBlock | null; ready: boolean }) =>
        useSqlImportFileRequest(apply, gate, ready),
      { initialProps: { gate: null as SqlImportFileBlock | null, ready: false } }
    );

    expect(apply).not.toHaveBeenCalled();
    expect(pushInfoNotice).not.toHaveBeenCalled();

    rerender({ gate: 'remote', ready: true });
    expect(apply).not.toHaveBeenCalled();
    expect(pushInfoNotice).toHaveBeenCalledWith('universalDrop.sqlImportRemote', {
      values: { name: 'cold.csv' },
    });
  });

  it('delivers a multi-file batch in one call when applyBatch is provided', () => {
    const apply = vi.fn();
    const applyBatch = vi.fn();
    renderHook(() => useSqlImportFileRequest(apply, null, true, applyBatch));

    const first = csv('events.csv');
    const second = csv('campaigns.csv');
    requestSqlImportFiles([first, second]);

    expect(applyBatch).toHaveBeenCalledWith([first, second]);
    expect(apply).not.toHaveBeenCalled();
  });
});
