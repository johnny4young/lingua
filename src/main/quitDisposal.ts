/**
 * `will-quit` handler that runs disposal once and exits when it settles. Every
 * quit request during the bounded disposal window is held too, so a repeated
 * Cmd+Q cannot skip PTY, temp-dir and SQL cleanup.
 */
export function createQuitDisposalHandler(
  dispose: () => Promise<void>,
  exit: () => void
): (event: { preventDefault(): void }) => void {
  let disposal: Promise<void> | null = null;
  return event => {
    event.preventDefault();
    disposal ??= dispose()
      .catch(() => undefined)
      .finally(exit);
  };
}
