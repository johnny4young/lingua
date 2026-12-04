import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UniversalDropOverlay } from '@/components/Layout/UniversalDropOverlay';

const pushErrorNotice = vi.hoisted(() => vi.fn());
const handleUniversalFileDrop = vi.hoisted(() => vi.fn());
const handleUniversalFileDropBatch = vi.hoisted(() => vi.fn());

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushErrorNotice,
}));

vi.mock('../../../src/renderer/runtime/universalFileDrop', () => ({
  handleUniversalFileDrop,
  handleUniversalFileDropBatch,
}));

function dropEvent(...files: File[]): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files },
  });
  return event;
}

describe('UniversalDropOverlay', () => {
  it('turns a failed drop route into a parse-error notice instead of an unhandled rejection', async () => {
    handleUniversalFileDropBatch.mockRejectedValueOnce(new Error('chunk load failed'));
    render(<UniversalDropOverlay />);

    window.dispatchEvent(dropEvent(new File(['{}'], 'broken.json')));

    await waitFor(() =>
      expect(pushErrorNotice).toHaveBeenCalledWith('universalDrop.parseError', {
        values: { name: 'broken.json' },
      })
    );
  });

  it('forwards every file from a multi-file drop instead of dropping only the first', async () => {
    handleUniversalFileDropBatch.mockResolvedValueOnce([]);
    render(<UniversalDropOverlay />);

    const first = new File(['a\n1\n'], 'events.csv', { type: 'text/csv' });
    const second = new File(['b\n2\n'], 'campaigns.csv', { type: 'text/csv' });
    window.dispatchEvent(dropEvent(first, second));

    await waitFor(() =>
      expect(handleUniversalFileDropBatch).toHaveBeenCalledWith([first, second])
    );
  });
});
