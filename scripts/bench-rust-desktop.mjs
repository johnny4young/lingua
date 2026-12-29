#!/usr/bin/env node

/**
 * Reproducible local benchmark for the opt-in Rust desktop shell (`rust/desktop`)
 * vs the installed Electron runtime on the same machine.
 *
 * Measures:
 * - Rust desktop release binary size and desktop renderer bundle size
 * - Cold launch wall-clock time to renderer mount + full IPC `--smoke-probe`
 * - Peak RSS of the Rust shell process (macOS `/usr/bin/time -l` or Linux `/usr/bin/time -v`)
 * - Installed Electron framework footprint on disk for side-by-side size context
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { stripArgSeparator } from './lib/cli-args.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER_DIR = path.join(repoRoot, '.vite', 'renderer', 'main_window');
const RUST_MANIFEST = path.join(repoRoot, 'rust', 'desktop', 'Cargo.toml');

export function parsePeakRssBytes(stderrText, platform = process.platform) {
  if (platform === 'darwin') {
    const match = /^\s*(\d+)\s+maximum resident set size/mu.exec(stderrText);
    return match ? Number(match[1]) : null;
  }
  const kbMatch = /Maximum resident set size \(kbytes\):\s*(\d+)/u.exec(stderrText);
  return kbMatch ? Number(kbMatch[1]) * 1024 : null;
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function directorySizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return null;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  }
  return total;
}

function formatMiB(bytes) {
  if (bytes === null || bytes === undefined) return 'n/a';
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function parseRunsArg(args) {
  const runsArg = args.find((a) => a.startsWith('--runs='));
  if (!runsArg) return 3;
  const parsed = Number(runsArg.slice('--runs='.length));
  if (!Number.isFinite(parsed)) return 3;
  return Math.max(1, Math.min(10, Math.trunc(parsed)));
}

function runTimedProbe(binaryPath, rendererDir, timeoutMs) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingua-rust-bench-'));
  try {
    const userDataDir = path.join(tmpDir, 'user-data');
    const probeFile = path.join(tmpDir, 'probe.json');
    const args = [
      '--renderer-dir',
      rendererDir,
      '--user-data-dir',
      userDataDir,
      '--smoke-probe',
      probeFile,
      '--smoke-timeout-ms',
      String(timeoutMs),
    ];

    const spawnOpts = {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs + 10_000,
    };
    const started = process.hrtime.bigint();
    let res;
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/time')) {
      res = spawnSync('/usr/bin/time', ['-l', binaryPath, ...args], spawnOpts);
    } else if (process.platform === 'linux' && fs.existsSync('/usr/bin/time')) {
      res = spawnSync('/usr/bin/time', ['-v', binaryPath, ...args], spawnOpts);
    } else {
      res = spawnSync(binaryPath, args, spawnOpts);
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    const probe = fs.existsSync(probeFile)
      ? JSON.parse(fs.readFileSync(probeFile, 'utf8'))
      : null;

    if (res.error) {
      throw res.error;
    }
    if ((res.status ?? 1) !== 0 || !probe?.ok) {
      throw new Error(
        `Rust desktop smoke probe failed (status=${res.status}): ${probe?.error ?? res.stderr?.trim() ?? 'unknown error'}`
      );
    }
    if (Array.isArray(probe.consoleErrors) && probe.consoleErrors.length > 0) {
      throw new Error(`Rust desktop smoke probe reported console errors: ${probe.consoleErrors.join('; ')}`);
    }

    return {
      elapsedMs: Math.round(elapsedMs * 10) / 10,
      peakRssBytes: parsePeakRssBytes(res.stderr ?? ''),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2)) {
  const args = stripArgSeparator(argv);
  const asJson = args.includes('--json');
  const skipBuild = args.includes('--skip-build');
  const runs = parseRunsArg(args);
  const timeoutMs = 20_000;

  if (!skipBuild) {
    const bridge = spawnSync(
      process.execPath,
      [path.join('scripts', 'build-rust-desktop-bridge.mjs')],
      { cwd: repoRoot, stdio: 'inherit' }
    );
    if (bridge.error) {
      console.error(`Failed to run bridge build: ${bridge.error.message}`);
      return 1;
    }
    if ((bridge.status ?? 1) !== 0) return bridge.status ?? 1;

    if (!fs.existsSync(path.join(RENDERER_DIR, 'index.html'))) {
      const bundles = spawnSync('pnpm', ['run', 'build:desktop-bundles'], {
        cwd: repoRoot,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
      if (bundles.error) {
        console.error(`Failed to run pnpm build:desktop-bundles: ${bundles.error.message}`);
        return 1;
      }
      if ((bundles.status ?? 1) !== 0) return bundles.status ?? 1;
    }

    const cargo = spawnSync(
      'cargo',
      ['build', '--locked', '--release', '--manifest-path', RUST_MANIFEST],
      { cwd: repoRoot, stdio: 'inherit' }
    );
    if (cargo.error) {
      console.error(`Failed to run cargo build: ${cargo.error.message}`);
      return 1;
    }
    if ((cargo.status ?? 1) !== 0) return cargo.status ?? 1;
  }

  const exeName = process.platform === 'win32' ? 'lingua-desktop.exe' : 'lingua-desktop';
  const binaryPath = path.join(repoRoot, 'rust', 'desktop', 'target', 'release', exeName);
  if (!fs.existsSync(binaryPath)) {
    console.error(`Missing release binary at ${path.relative(repoRoot, binaryPath)}`);
    return 1;
  }
  if (!fs.existsSync(path.join(RENDERER_DIR, 'index.html'))) {
    console.error(`Missing renderer bundle at ${path.relative(repoRoot, RENDERER_DIR)}`);
    return 1;
  }

  const rustBinaryBytes = fs.statSync(binaryPath).size;
  const rendererBytes = directorySizeBytes(RENDERER_DIR);
  const electronDistBytes = directorySizeBytes(path.join(repoRoot, 'node_modules', 'electron', 'dist'));

  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    samples.push(runTimedProbe(binaryPath, RENDERER_DIR, timeoutMs));
  }

  const summary = {
    platform: process.platform,
    arch: process.arch,
    runs,
    rustBinaryBytes,
    rendererBytes,
    rustTotalBytes: rustBinaryBytes + (rendererBytes ?? 0),
    electronRuntimeBytes: electronDistBytes,
    medianStartupMs: median(samples.map((s) => s.elapsedMs)),
    medianPeakRssBytes: median(samples.map((s) => s.peakRssBytes).filter((v) => v !== null)),
    samples,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('');
    console.log('| Metric | Rust desktop (`tao` + `wry`) | Electron runtime (`node_modules/electron/dist`) |');
    console.log('| --- | --- | --- |');
    console.log(`| Host binary / runtime on disk | ${formatMiB(summary.rustBinaryBytes)} | ${formatMiB(summary.electronRuntimeBytes)} |`);
    console.log(`| Desktop renderer bundle | ${formatMiB(summary.rendererBytes)} | ${formatMiB(summary.rendererBytes)} |`);
    console.log(`| Combined shell + renderer | ${formatMiB(summary.rustTotalBytes)} | ${formatMiB(summary.electronRuntimeBytes !== null && summary.rendererBytes !== null ? summary.electronRuntimeBytes + summary.rendererBytes : null)} |`);
    console.log(`| Cold launch + smoke probe (median of ${runs}) | ${summary.medianStartupMs} ms | — |`);
    console.log(`| Host process peak RSS (median of ${runs}) | ${formatMiB(summary.medianPeakRssBytes)} | — |`);
  }
  return 0;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
