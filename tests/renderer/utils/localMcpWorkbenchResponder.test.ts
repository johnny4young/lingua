import { describe, expect, it, vi } from 'vitest';
import { installLocalMcpWorkbenchResponder } from '../../../src/renderer/utils/localMcpWorkbenchResponder';

describe('installLocalMcpWorkbenchResponder', () => {
  it('unsubscribes the previous listener on re-install (HMR idempotency)', () => {
    const disposer1 = vi.fn();
    const disposer2 = vi.fn();
    const onWorkbenchQuery = vi
      .fn()
      .mockReturnValueOnce(disposer1)
      .mockReturnValueOnce(disposer2);

    window.lingua = {
      ...(window.lingua ?? {}),
      localMcp: {
        onWorkbenchQuery,
        answerWorkbenchQuery: vi.fn(async () => undefined),
      },
    } as never;

    installLocalMcpWorkbenchResponder();
    expect(disposer1).not.toHaveBeenCalled();

    installLocalMcpWorkbenchResponder();
    expect(disposer1).toHaveBeenCalledOnce();
    expect(disposer2).not.toHaveBeenCalled();
  });
});
