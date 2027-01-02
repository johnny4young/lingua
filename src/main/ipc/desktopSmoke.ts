import { app, BrowserWindow, ipcMain } from 'electron';
import { typedHandle } from './typedHandle';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  getBlockedOfflineSmokeUrls,
  isOfflineSmokeRequested,
} from '../offlineSmoke';
import { DESKTOP_SMOKE_FLAG } from '../../shared/desktopSmoke';
import { readProcessFootprints } from '../processFootprint';
import { collectRendererGarbage } from '../rendererGarbage';

const SMOKE_ARTIFACT_DIR_PREFIX = '--lingua-smoke-artifact-dir=';
const SMOKE_LICENSE_TOKEN_PREFIX = '--lingua-smoke-license-token=';
const SMOKE_LAUNCHED_AT_ENV = 'LINGUA_SMOKE_LAUNCHED_AT_MS';
const SMOKE_LICENSE_TOKEN_ENV = 'LINGUA_DESKTOP_SMOKE_LICENSE_TOKEN';

/**
 * Desktop smoke IPC is opt-in only. The handlers are registered in every
 * desktop boot, but each side-effectful operation below checks this gate before
 * capturing screenshots, writing files, or exiting the app. That keeps the
 * preload surface inert for normal production sessions while still letting the
 * packaged release smoke reuse the real app binary.
 */
function isDesktopSmokeEnabled(): boolean {
  return (
    process.env.LINGUA_DESKTOP_SMOKE === '1' ||
    process.argv.includes(DESKTOP_SMOKE_FLAG)
  );
}

/**
 * Renderer arguments that let the sandboxed preload see smoke mode. A packaged
 * renderer does not inherit the launcher's environment or main's argv.
 */
export function desktopSmokeRendererArguments(): string[] {
  return isDesktopSmokeEnabled() ? [DESKTOP_SMOKE_FLAG] : [];
}

/**
 * packaged-subset gate. When the smoke harness is
 * launched against a release artifact (the `.app` bundle on macOS),
 * we run a reduced 2-case subset (javascript + python) instead of the
 * full 9-case matrix. The full matrix already runs against the dev
 * server in `pnpm run smoke:desktop`; the packaged run is a release
 * gate that proves the binary boots and the runtime-critical paths
 * (renderer load + Pyodide vendored offline) still work end-to-end.
 */
function isPackagedSubsetRequested(): boolean {
  return process.env.LINGUA_DESKTOP_SMOKE_PACKAGED_SUBSET === '1';
}

function getArtifactDir(): string | null {
  const artifactDir =
    process.env.LINGUA_SMOKE_ARTIFACT_DIR ??
    process.argv
      .find((arg) => arg.startsWith(SMOKE_ARTIFACT_DIR_PREFIX))
      ?.slice(SMOKE_ARTIFACT_DIR_PREFIX.length);
  return artifactDir ? path.resolve(artifactDir) : null;
}

function getLaunchedAtMs(): number | null {
  const value = process.env[SMOKE_LAUNCHED_AT_ENV];
  if (!value) return null;

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function getSmokeLicenseToken(): string | null {
  if (!isDesktopSmokeEnabled()) return null;

  const argvToken = process.argv
    .find((arg) => arg.startsWith(SMOKE_LICENSE_TOKEN_PREFIX))
    ?.slice(SMOKE_LICENSE_TOKEN_PREFIX.length);

  return argvToken ?? process.env[SMOKE_LICENSE_TOKEN_ENV] ?? null;
}

/**
 * Artifact names originate in renderer-side smoke case labels. Keep filenames
 * deterministic and path-free before joining them with the harness-provided
 * artifact directory; the directory itself is resolved separately by
 * `getArtifactDir()`.
 */
function sanitizeArtifactName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '') || 'artifact';
}

async function ensureArtifactDir(): Promise<string | null> {
  const artifactDir = getArtifactDir();
  if (!artifactDir) {
    return null;
  }

  await mkdir(artifactDir, { recursive: true });
  return artifactDir;
}

export function registerDesktopSmokeHandlers(): void {
  // Read-only config is safe to expose even when the smoke is disabled; callers
  // use `enabled` to decide whether to continue the scripted run.
  typedHandle('desktop-smoke:get-config', async () => {
    const launchedAtMs = getLaunchedAtMs();
    const licenseToken = getSmokeLicenseToken();
    const sqlLocal = process.env.LINGUA_DESKTOP_SMOKE_SQL_LOCAL;

    return {
      enabled: isDesktopSmokeEnabled(),
      artifactDir: getArtifactDir(),
      arch: process.arch,
      offline: isOfflineSmokeRequested(),
      packagedSubset: isPackagedSubsetRequested(),
      ...(sqlLocal === 'native' || sqlLocal === 'wasm' ? { sqlLocal } : {}),
      ...(licenseToken ? { licenseToken } : {}),
      ...(launchedAtMs === null ? {} : { launchedAtMs }),
    };
  });

  // Offline blocking evidence is only meaningful during the offline smoke. A
  // disabled run gets an empty list instead of stale state from a previous app
  // launch.
  typedHandle('desktop-smoke:get-offline-blocks', async () => {
    if (!isDesktopSmokeEnabled() || !isOfflineSmokeRequested()) {
      return [];
    }
    return getBlockedOfflineSmokeUrls();
  });

  typedHandle('desktop-smoke:get-memory-snapshot', async (event) => {
    if (!isDesktopSmokeEnabled()) {
      return { ok: false as const, reason: 'smoke-disabled' as const };
    }

    if (typeof process.memoryUsage !== 'function') {
      return { ok: false as const, reason: 'unsupported' as const };
    }

    // Uncollected garbage varies with runner speed; the budget tracks retained memory.
    const collectedIsolates = await collectRendererGarbage(event.sender);

    const processMemory = process.memoryUsage();
    const appMetrics =
      typeof app.getAppMetrics === 'function' ? app.getAppMetrics() : [];
    const footprints = await readProcessFootprints(appMetrics.map((metric) => metric.pid));

    return {
      ok: true as const,
      capturedAt: new Date().toISOString(),
      collectedIsolates,
      process: {
        rssBytes: processMemory.rss,
        heapTotalBytes: processMemory.heapTotal,
        heapUsedBytes: processMemory.heapUsed,
        externalBytes: processMemory.external,
        arrayBuffersBytes: processMemory.arrayBuffers,
      },
      chromium: appMetrics.map((metric) => ({
        type: metric.type,
        pid: metric.pid,
        workingSetSizeBytes: metric.memory.workingSetSize * 1024,
        peakWorkingSetSizeBytes: metric.memory.peakWorkingSetSize * 1024,
        // Electron types `privateBytes` as optional (deprecated field);
        // the snapshot contract promises a number, so coalesce a missing
        // reading to 0 rather than leaking `undefined` across the wire.
        privateBytes: metric.memory.privateBytes ?? 0,
        footprintBytes: footprints?.get(metric.pid) ?? null,
        ...(metric.type === 'Utility' && metric.name ? { name: metric.name } : {}),
      })),
    };
  });

  typedHandle('desktop-smoke:capture', async (event, name: string) => {
    if (!isDesktopSmokeEnabled()) {
      return null;
    }

    const artifactDir = await ensureArtifactDir();
    if (!artifactDir) {
      return null;
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) {
      return null;
    }

    const image = await window.capturePage();
    const filePath = path.join(artifactDir, `${sanitizeArtifactName(name)}.png`);
    await writeFile(filePath, image.toPNG());
    return filePath;
  });

  typedHandle('desktop-smoke:write-json-artifact', async (_event, name: string, payload: unknown) => {
    if (!isDesktopSmokeEnabled()) {
      return null;
    }

    const artifactDir = await ensureArtifactDir();
    if (!artifactDir) {
      return null;
    }

    const filePath = path.join(artifactDir, sanitizeArtifactName(name));
    await writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return filePath;
  });

  ipcMain.on('desktop-smoke:finish', (_event, success: boolean) => {
    if (!isDesktopSmokeEnabled()) {
      return;
    }

    // Let the renderer finish sending its final IPC response before terminating
    // the process. Exiting synchronously here can truncate the harness summary.
    setImmediate(() => {
      app.exit(success ? 0 : 1);
    });
  });
}
