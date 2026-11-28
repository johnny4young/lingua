import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIXTURE_MINIMAL_JS } from '../shared/runCapsule.fixtures';

const mocks = vi.hoisted(() => ({
  exportCapsuleWithNotice: vi.fn(),
  pushWarningNotice: vi.fn(),
}));

vi.mock('@/utils/statusNotice', () => ({ pushWarningNotice: mocks.pushWarningNotice }));

describe('exportCapsuleOnDemand', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.doUnmock('@/utils/exportCapsule');
    vi.restoreAllMocks();
    mocks.exportCapsuleWithNotice.mockReset();
    mocks.pushWarningNotice.mockReset();
  });

  it('loads the exporter on demand and exports through the shared notice flow', async () => {
    mocks.exportCapsuleWithNotice.mockResolvedValue(true);
    vi.doMock('@/utils/exportCapsule', () => ({ exportCapsuleWithNotice: mocks.exportCapsuleWithNotice }));
    const { exportCapsuleOnDemand } = await import('@/components/Editor/runCapsuleExportLoader');

    await expect(exportCapsuleOnDemand(FIXTURE_MINIMAL_JS)).resolves.toBe(true);
    expect(mocks.exportCapsuleWithNotice).toHaveBeenCalledWith(FIXTURE_MINIMAL_JS);
  });

  it('surfaces a failed exporter chunk through localized recovery copy', async () => {
    vi.doMock('@/utils/exportCapsule', () => {
      throw new Error('export pipeline unavailable');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { exportCapsuleOnDemand } = await import('@/components/Editor/runCapsuleExportLoader');

    await expect(exportCapsuleOnDemand(FIXTURE_MINIMAL_JS)).resolves.toBe(false);
    expect(consoleError).toHaveBeenCalledWith('[run-capsule] failed to load the export pipeline', expect.anything());
    expect(mocks.pushWarningNotice).toHaveBeenCalledWith('results.actions.exportCapsule.loadFailed');
    expect(mocks.exportCapsuleWithNotice).not.toHaveBeenCalled();
  });

  it('resolves false with the same recovery copy when the export itself throws', async () => {
    mocks.exportCapsuleWithNotice.mockRejectedValue(new Error('serialize failed'));
    vi.doMock('@/utils/exportCapsule', () => ({ exportCapsuleWithNotice: mocks.exportCapsuleWithNotice }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { exportCapsuleOnDemand } = await import('@/components/Editor/runCapsuleExportLoader');

    await expect(exportCapsuleOnDemand(FIXTURE_MINIMAL_JS)).resolves.toBe(false);
    expect(mocks.pushWarningNotice).toHaveBeenCalledWith('results.actions.exportCapsule.loadFailed');
  });
});
