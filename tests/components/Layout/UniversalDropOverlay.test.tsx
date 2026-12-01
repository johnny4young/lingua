import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UniversalDropOverlay } from '@/components/Layout/UniversalDropOverlay';

const pushErrorNotice = vi.hoisted(() => vi.fn());
const handleUniversalFileDrop = vi.hoisted(() => vi.fn());

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushErrorNotice,
}));

vi.mock('../../../src/renderer/runtime/universalFileDrop', () => ({
  handleUniversalFileDrop,
}));

function dropEvent(file: File): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files: [file] },
  });
  return event;
}

describe('UniversalDropOverlay', () => {
  it('turns a failed drop route into a parse-error notice instead of an unhandled rejection', async () => {
    handleUniversalFileDrop.mockRejectedValue(new Error('chunk load failed'));
    render(<UniversalDropOverlay />);

    window.dispatchEvent(dropEvent(new File(['{}'], 'broken.json')));

    await waitFor(() =>
      expect(pushErrorNotice).toHaveBeenCalledWith('universalDrop.parseError', {
        values: { name: 'broken.json' },
      })
    );
  });
});
