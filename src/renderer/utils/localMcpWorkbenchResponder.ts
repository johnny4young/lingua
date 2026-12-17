let unsubscribe: (() => void) | null = null;

/** Answers the desktop MCP server's workbench queries; the snapshot builder loads on the first query. */
export function installLocalMcpWorkbenchResponder(): void {
  unsubscribe?.();
  unsubscribe = null;
  const bridge = typeof window === 'undefined' ? undefined : window.lingua?.localMcp;
  if (!bridge?.onWorkbenchQuery || !bridge.answerWorkbenchQuery) return;
  const answer = bridge.answerWorkbenchQuery;
  unsubscribe = bridge.onWorkbenchQuery(({ requestId, request }) => {
    void import('./localMcpWorkbenchSnapshot')
      .then(({ answerWorkbenchRequest }) => answerWorkbenchRequest(request))
      .catch(() => ({ ok: false, reason: 'unavailable' }) as const)
      .then(result => answer(requestId, result))
      .catch(() => undefined);
  });
}
