/** Read by main and by the sandboxed preload, which receives it via additionalArguments. */
export const DESKTOP_SMOKE_FLAG = '--lingua-desktop-smoke';

export function isDesktopSmokeEnabled(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv
): boolean {
  return env.LINGUA_DESKTOP_SMOKE === '1' || argv.includes(DESKTOP_SMOKE_FLAG);
}
