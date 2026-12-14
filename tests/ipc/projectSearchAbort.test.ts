import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  resolveOrThrow: vi.fn(),
  searchProjectText: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
  app: { isPackaged: false },
}));
vi.mock('../../src/main/ipc/fs/fsShared', async (importActual) => ({
  ...(await importActual<typeof import('../../src/main/ipc/fs/fsShared')>()),
  resolveOrThrow: mocks.resolveOrThrow,
}));
vi.mock('../../src/main/ipc/fs/projectTextSearch', () => ({
  searchProjectText: mocks.searchProjectText,
}));

import { registerSearchReplaceHandlers } from '../../src/main/ipc/fs/fsSearchReplace';

beforeEach(() => {
  mocks.handlers.clear();
  registerSearchReplaceHandlers();
});

it('lets the newest search finish when an older one resolves its root later', async () => {
  let releaseOlder!: (value: { absolutePath: string }) => void;
  mocks.resolveOrThrow
    .mockReturnValueOnce(new Promise((resolve) => { releaseOlder = resolve; }))
    .mockResolvedValueOnce({ absolutePath: '/project' });
  let finishNewest!: () => void;
  const signals = new Map<string, AbortSignal>();
  mocks.searchProjectText.mockImplementation(
    ({ query, signal }: { query: string; signal: AbortSignal }) => {
      signals.set(query, signal);
      if (query === 'fo') return Promise.resolve({ results: [] });
      return new Promise((resolve) => { finishNewest = () => resolve({ results: [] }); });
    }
  );
  const search = mocks.handlers.get('fs:searchInFiles')!;
  const event = { sender: { id: 1 } };

  const older = search(event, 'root', '', 'fo', {});
  const newest = search(event, 'root', '', 'foo', {});
  await vi.waitFor(() => expect(signals.has('foo')).toBe(true));
  releaseOlder({ absolutePath: '/project' });
  await older;

  expect(signals.get('fo')!.aborted).toBe(true);
  expect(signals.get('foo')!.aborted).toBe(false);
  finishNewest();
  await newest;
});
