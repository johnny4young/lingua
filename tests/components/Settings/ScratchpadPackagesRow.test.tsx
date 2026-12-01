import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScratchpadPackagesRow } from '../../../src/renderer/components/Settings/ScratchpadPackagesRow';
import type { ScratchpadPackageMutationResult } from '../../../src/shared/scratchpadPackages';

function mountWith(install: () => Promise<ScratchpadPackageMutationResult>) {
  Object.defineProperty(window, 'lingua', {
    value: {
      platform: 'darwin',
      dependencies: {
        scratchpad: {
          list: vi.fn().mockResolvedValue({ cacheDir: '/cache', packages: [] }),
          install: vi.fn(install),
          remove: vi.fn(),
          clear: vi.fn(),
        },
      },
    },
    configurable: true,
    writable: true,
  });
  render(<ScratchpadPackagesRow />);
  fireEvent.change(screen.getByTestId('scratchpad-packages-input'), {
    target: { value: 'dayjs@^1.11' },
  });
  fireEvent.click(screen.getByTestId('scratchpad-packages-install'));
}

describe('ScratchpadPackagesRow failures', () => {
  afterEach(() => {
    delete (window as Window & { lingua?: unknown }).lingua;
  });

  it('localizes the failure and keeps raw npm output as secondary detail', async () => {
    mountWith(async () => ({
      ok: false,
      packages: [],
      reason: 'npm-failed',
      detail: 'npm ERR! 404 Not Found',
    }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not install package into scratchpad cache.');
    expect(screen.getByTestId('scratchpad-packages-error-detail').textContent).toBe(
      'npm ERR! 404 Not Found'
    );
  });

  it('explains a missing npm without English text from main', async () => {
    mountWith(async () => ({ ok: false, packages: [], reason: 'npm-not-found' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('npm was not found on PATH.')
    );
    expect(screen.queryByTestId('scratchpad-packages-error-detail')).toBeNull();
  });
});
