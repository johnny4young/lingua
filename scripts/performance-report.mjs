#!/usr/bin/env node

import { gzipSync } from 'node:zlib';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const DEFAULT_BASELINE_PATH = path.join(repoRoot, 'docs', 'performance', 'baseline.json');
const DEFAULT_OUTPUT_DIR = path.join(repoRoot, 'output', 'performance');
const DEFAULT_DESKTOP_SMOKE_PERFORMANCE_PATH = path.join(
  repoRoot,
  'output',
  'playwright',
  'desktop-smoke',
  'desktop-smoke-performance.json'
);

const DEFAULT_TARGETS = [
  {
    id: 'web',
    label: 'Web build',
    root: path.join(repoRoot, 'dist', 'web'),
    required: true,
    // Production web builds point Ruby and DuckDB at the owned R2 runtime
    // URLs; only the hermetic e2e build (LINGUA_WEB_RUNTIME_SAME_ORIGIN=1)
    // copies those WASM files into dist/web. Their presence means the byte
    // totals describe a build that never ships, so the check rejects the
    // shape instead of reporting a wall of runtime overages.
    rejectSameOriginRuntime: true,
  },
  {
    id: 'renderer',
    label: 'Desktop renderer build',
    root: path.join(repoRoot, '.vite', 'renderer', 'main_window'),
    required: false,
    // The desktop bundle ships every runtime same-origin by design.
    rejectSameOriginRuntime: false,
  },
];

const CATEGORY_ORDER = ['initial', 'runtime', 'worker', 'utility', 'lazy', 'fonts', 'other'];
// The GPU process follows the frames being painted (100 to 650 MB within seconds), so the
// memory budget counts every other process.
const FOOTPRINT_EXCLUDED_PROCESS_TYPES = new Set(['GPU']);
const MEMORY_BUDGET_HEADROOM = 1.15;
const BUDGET_HEADROOM_BY_CATEGORY = {
  initial: 1.1,
  lazy: 1.15,
  utility: 1.15,
  worker: 1.1,
  runtime: 1,
  fonts: 1.05,
  other: 1.1,
};

const UTILITY_CHUNK_PATTERNS = [
  /babel-/iu,
  /estree-/iu,
  /html-/iu,
  /marked/iu,
  /plugin-/iu,
  /postcss-/iu,
  /purify/iu,
  /spark-md5/iu,
  /standalone-/iu,
  /typescript-/iu,
];

/** Runtime assets that only exist in a same-origin (e2e) web build. */
const SAME_ORIGIN_RUNTIME_PATTERNS = [/duckdb-eh[^/]*\.wasm$/iu, /ruby\+stdlib[^/]*\.wasm$/iu];

/**
 * A category that measures far below its committed baseline is a budget
 * that stopped protecting anything: the ceiling still sits at the old size
 * plus headroom, so a regression back up to it passes silently. The check
 * warns (or fails with --fail-on-slack) when a tracked category is under
 * this fraction of its baseline, which is the signal to re-baseline.
 */
const BUDGET_SLACK_RATIO = 0.75;
const BUDGET_SLACK_CATEGORIES = ['initial', 'lazy', 'utility'];
const INITIAL_FILE_COUNT_SLACK = 6;

function normalizeRelativePath(value) {
  return value.split(path.sep).join('/');
}

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(root) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }
  await walk(root);
  return files;
}

/**
 * Extract the JS/CSS files eagerly referenced by an HTML entrypoint.
 * Performance budgets treat these as `initial` assets because the browser
 * needs them before the app can render; lazy chunks discovered elsewhere in
 * the output tree are classified separately.
 */
export function parseInitialAssetReferences(html) {
  const initial = new Set();
  const attrPattern = /\b(?:src|href)=["']([^"']+)["']/giu;
  let match;
  while ((match = attrPattern.exec(html)) !== null) {
    const value = match[1];
    if (!value) continue;
    if (!/\.(?:js|css)$/iu.test(value)) continue;
    initial.add(value.replace(/^\.\//u, '').replace(/^\//u, ''));
  }
  return initial;
}

/**
 * Bucket one emitted file into the budget category used by
 * `docs/performance/baseline.json`. The categories are intentionally broad:
 * they make regressions actionable without depending on Vite/Rollup hash
 * names, and they keep runtime WASM separate from JavaScript chunk growth.
 */
export function classifyAsset(relativePath, initialAssets = new Set()) {
  const normalized = normalizeRelativePath(relativePath);
  const baseName = path.basename(normalized);
  if (initialAssets.has(normalized)) return 'initial';
  if (normalized.startsWith('pyodide/') || /\.(?:wasm|zip)$/iu.test(baseName)) {
    return 'runtime';
  }
  if (/worker/iu.test(baseName)) return 'worker';
  if (UTILITY_CHUNK_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return 'utility';
  }
  if (normalized.startsWith('assets/') && /\.(?:js|css)$/iu.test(baseName)) {
    return 'lazy';
  }
  if (normalized.startsWith('fonts/')) return 'fonts';
  return 'other';
}

function createEmptyCategoryTotals() {
  return Object.fromEntries(
    CATEGORY_ORDER.map((category) => [
      category,
      { files: 0, bytes: 0, gzipBytes: 0 },
    ])
  );
}

function addToTotals(totals, category, bytes, gzipBytes) {
  const bucket = totals[category] ?? totals.other;
  bucket.files += 1;
  bucket.bytes += bytes;
  bucket.gzipBytes += gzipBytes;
}

/**
 * Measure one build output root. Required targets fail loudly when missing;
 * optional targets return an unavailable record so local web-only checks do
 * not require a desktop renderer build.
 */
export async function collectBuildTarget(target) {
  if (!(await pathExists(target.root))) {
    if (target.required) {
      throw new Error(
        `${target.label} output is missing at ${target.root}. Run the matching build before collecting performance metrics.`
      );
    }
    return {
      id: target.id,
      label: target.label,
      root: target.root,
      available: false,
      reason: 'missing-build-output',
      categories: createEmptyCategoryTotals(),
      assets: [],
      initialAssets: [],
      sameOriginRuntimeAssets: [],
      rejectSameOriginRuntime: Boolean(target.rejectSameOriginRuntime),
    };
  }

  const htmlPath = path.join(target.root, 'index.html');
  const initialAssets = (await pathExists(htmlPath))
    ? parseInitialAssetReferences(await readFile(htmlPath, 'utf8'))
    : new Set();
  const files = await listFiles(target.root);
  const categories = createEmptyCategoryTotals();
  const assets = [];
  const sameOriginRuntimeAssets = [];

  for (const filePath of files) {
    const relativePath = normalizeRelativePath(path.relative(target.root, filePath));
    if (SAME_ORIGIN_RUNTIME_PATTERNS.some((pattern) => pattern.test(relativePath))) {
      sameOriginRuntimeAssets.push(relativePath);
    }
    const bytes = (await stat(filePath)).size;
    const gzipBytes = gzipSync(await readFile(filePath)).byteLength;
    const category = classifyAsset(relativePath, initialAssets);
    addToTotals(categories, category, bytes, gzipBytes);
    assets.push({ path: relativePath, category, bytes, gzipBytes });
  }

  assets.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path));

  return {
    id: target.id,
    label: target.label,
    root: target.root,
    available: true,
    categories,
    assets,
    initialAssets: [...initialAssets].sort(),
    sameOriginRuntimeAssets: sameOriginRuntimeAssets.sort(),
    rejectSameOriginRuntime: Boolean(target.rejectSameOriginRuntime),
  };
}

export function isSameOriginRuntimeShape(target) {
  return Boolean(
    target?.available &&
      target.rejectSameOriginRuntime &&
      target.sameOriginRuntimeAssets?.length > 0
  );
}

/**
 * Pick the targets named by --target=<id>[,<id>]; every id must exist so a
 * typo cannot silently turn a baseline refresh into a no-op.
 */
export function selectTargets(
  targets, ids, { requireAllTargets = false, requireSelectedTargets = false } = {}
) {
  if (requireAllTargets && ids?.length > 0) {
    throw new Error('--target cannot be combined with --require-all-targets.');
  }
  if (!ids || ids.length === 0) return targets;
  const byId = new Map(targets.map((target) => [target.id, target]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown performance target(s): ${unknown.join(', ')}. Known targets: ${[...byId.keys()].join(', ')}.`
    );
  }
  return ids.map((id) => {
    const target = byId.get(id);
    return requireSelectedTargets ? { ...target, required: true } : target;
  });
}

/**
 * Create a new baseline from measured assets using the category-specific
 * headroom multipliers. This is the write path for `performance:baseline`,
 * not the check path used in CI.
 */
export function deriveBudgetsFromMeasurements(measurements) {
  const budgets = {};
  for (const target of measurements.targets) {
    if (!target.available) continue;
    budgets[target.id] = {};
    for (const category of CATEGORY_ORDER) {
      const total = target.categories[category];
      const multiplier = BUDGET_HEADROOM_BY_CATEGORY[category] ?? 1.1;
      budgets[target.id][category] = {
        files: total.files,
        ...(category === 'initial' ? { maxFiles: total.files + INITIAL_FILE_COUNT_SLACK } : {}),
        baselineBytes: total.bytes,
        baselineGzipBytes: total.gzipBytes,
        maxBytes: Math.ceil(total.bytes * multiplier),
        maxGzipBytes: Math.ceil(total.gzipBytes * multiplier),
      };
    }
  }
  return budgets;
}

/**
 * Compare current measurements with the committed baseline and return every
 * violation instead of failing fast. CI prints the full set so reviewers can
 * see whether a change is a single chunk regression or a broad build shift.
 */
export function compareWithBudgets(measurements, baseline, { requireAllTargets = false } = {}) {
  const violations = [];
  const targetById = new Map(measurements.targets.map((target) => [target.id, target]));
  const baselineBudgets = baseline?.budgets ?? {};

  for (const [targetId, categoryBudgets] of Object.entries(baselineBudgets)) {
    const target = targetById.get(targetId);
    if (!target?.available) {
      if (requireAllTargets) {
        violations.push({
          target: targetId,
          category: 'target',
          metric: 'available',
          actual: 0,
          max: 1,
          message: `${targetId} build output is missing`,
        });
      }
      continue;
    }

    if (isSameOriginRuntimeShape(target)) {
      violations.push({
        target: targetId,
        category: 'shape',
        metric: 'same-origin-runtime',
        actual: target.sameOriginRuntimeAssets.length,
        max: 0,
        message: `${targetId} build is the same-origin runtime shape (${target.sameOriginRuntimeAssets.join(', ')}); rebuild without LINGUA_WEB_RUNTIME_SAME_ORIGIN before checking budgets`,
      });
      continue;
    }

    // A malformed target entry is reported by the unbudgeted-target pass below.
    if (!categoryBudgets || typeof categoryBudgets !== 'object') continue;

    for (const [category, budget] of Object.entries(categoryBudgets)) {
      const total = target.categories[category];
      if (!total) continue;
      for (const metric of ['bytes', 'gzipBytes']) {
        const maxKey = metric === 'bytes' ? 'maxBytes' : 'maxGzipBytes';
        const max = budget?.[maxKey];
        if (!Number.isFinite(max) || max < 0) {
          violations.push({
            target: targetId,
            category,
            metric,
            actual: total[metric],
            max: Number.NaN,
            // Use the same `metric` token in both message branches so log
            // greps for `${target}.${category}.${metric}` catch both the
            // missing-baseline and exceeded-budget cases.
            message: `${targetId}.${category}.${metric} budget (${maxKey}) is missing or invalid in the baseline`,
          });
          continue;
        }
        if (total[metric] > max) {
          violations.push({
            target: targetId,
            category,
            metric,
            actual: total[metric],
            max,
            message: `${targetId}.${category}.${metric} ${total[metric]} exceeds ${max}`,
          });
        }
      }
      if (Number.isFinite(budget?.maxFiles) && total.files > budget.maxFiles) {
        violations.push({
          target: targetId,
          category,
          metric: 'files',
          actual: total.files,
          max: budget.maxFiles,
          message: `${targetId}.${category}.files ${total.files} exceeds ${budget.maxFiles}`,
        });
      }
    }
  }

  // Fail closed the other way round too: a measured target or category the
  // baseline does not budget would otherwise pass every check unexamined.
  for (const target of measurements.targets) {
    if (!target.available) continue;
    const categoryBudgets = baselineBudgets[target.id];
    if (!categoryBudgets || typeof categoryBudgets !== 'object') {
      violations.push({
        target: target.id,
        category: 'target',
        metric: 'budget',
        actual: 1,
        max: 0,
        message: `${target.id} was measured but has no budgets in the baseline; add them with pnpm run performance:baseline --target=${target.id}`,
      });
      continue;
    }
    // A rejected same-origin shape already reports exactly one violation.
    if (isSameOriginRuntimeShape(target)) continue;
    for (const category of CATEGORY_ORDER) {
      const total = target.categories?.[category];
      if (!total || total.files === 0 || Object.hasOwn(categoryBudgets, category)) continue;
      violations.push({
        target: target.id,
        category,
        metric: 'budget',
        actual: total.bytes,
        max: Number.NaN,
        // Keep the `${target}.${category}.${metric}` token used by every
        // other budget violation so log greps catch this case too.
        message: `${target.id}.${category}.budget was measured but has no budget in the baseline; refresh it with pnpm run performance:baseline --target=${target.id}`,
      });
    }
  }

  return violations;
}

/**
 * Categories measuring far below their committed baseline. Not a failure by
 * default: the report prints them so the maintainer re-baselines, and
 * --fail-on-slack turns them into a gate once the budgets are trusted.
 */
export function findBudgetSlack(measurements, baseline, { ratio = BUDGET_SLACK_RATIO } = {}) {
  const warnings = [];
  const baselineBudgets = baseline?.budgets ?? {};
  for (const target of measurements.targets) {
    if (!target.available || isSameOriginRuntimeShape(target)) continue;
    const categoryBudgets = baselineBudgets[target.id];
    if (!categoryBudgets) continue;
    for (const category of BUDGET_SLACK_CATEGORIES) {
      const total = target.categories[category];
      const budget = categoryBudgets[category];
      if (!total || !budget) continue;
      for (const metric of ['bytes', 'gzipBytes']) {
        const baselineKey = metric === 'bytes' ? 'baselineBytes' : 'baselineGzipBytes';
        const baselineValue = budget[baselineKey];
        if (typeof baselineValue !== 'number' || baselineValue <= 0) continue;
        if (total[metric] < baselineValue * ratio) {
          warnings.push({
            target: target.id,
            category,
            metric,
            actual: total[metric],
            baseline: baselineValue,
            ratio,
            message: `${target.id}.${category}.${metric} ${total[metric]} is below ${Math.round(ratio * 100)}% of its baseline ${baselineValue}; the budget has stopped protecting this category, refresh it with pnpm run performance:baseline --target=${target.id}`,
          });
        }
      }
    }
  }
  return warnings;
}

export function validateBaseline(baseline) {
  if (!baseline || typeof baseline !== 'object') {
    throw new Error('Performance baseline must be a JSON object.');
  }
  if (baseline.schemaVersion !== 1) {
    throw new Error('Performance baseline schemaVersion must be 1.');
  }
  if (!baseline.budgets || typeof baseline.budgets !== 'object') {
    throw new Error('Performance baseline is missing budgets.');
  }
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeTimingRecord(value) {
  if (!value || typeof value !== 'object') return null;

  return {
    runnerExecutionTimeMs: numberOrNull(value.runnerExecutionTimeMs),
    executionWallTimeMs: numberOrNull(value.executionWallTimeMs),
  };
}

/**
 * Footprint per process type for every snapshot that measured all of its
 * processes, and the snapshot where the non-GPU total peaked.
 */
export function summarizeSmokeFootprint(memorySnapshots) {
  const samples = [];
  for (const entry of Array.isArray(memorySnapshots) ? memorySnapshots : []) {
    const processes = entry?.snapshot?.ok === true ? entry.snapshot.chromium : null;
    if (!Array.isArray(processes) || processes.length === 0) continue;
    if (!processes.every((proc) => Number.isFinite(proc?.footprintBytes))) continue;
    const byType = {};
    let totalBytes = 0;
    let withoutGpuBytes = 0;
    for (const proc of processes) {
      byType[proc.type] = (byType[proc.type] ?? 0) + proc.footprintBytes;
      totalBytes += proc.footprintBytes;
      if (!FOOTPRINT_EXCLUDED_PROCESS_TYPES.has(proc.type)) withoutGpuBytes += proc.footprintBytes;
    }
    samples.push({
      label: typeof entry.label === 'string' ? entry.label : null,
      totalBytes,
      withoutGpuBytes,
      byType,
    });
  }
  if (samples.length === 0) {
    return { available: false, samples, peakWithoutGpuBytes: null, peakLabel: null };
  }
  const peak = samples.reduce((max, sample) =>
    sample.withoutGpuBytes > max.withoutGpuBytes ? sample : max
  );
  return {
    available: true,
    samples,
    peakWithoutGpuBytes: peak.withoutGpuBytes,
    peakLabel: peak.label,
  };
}

function summarizeSmokeMemorySnapshots(memorySnapshots) {
  const summary = {
    totalSnapshots: Array.isArray(memorySnapshots) ? memorySnapshots.length : 0,
    supportedSnapshots: 0,
    unsupportedSnapshots: 0,
    captureFailedSnapshots: 0,
    firstRssBytes: null,
    lastRssBytes: null,
    rssDeltaBytes: null,
    firstHeapUsedBytes: null,
    lastHeapUsedBytes: null,
    heapUsedDeltaBytes: null,
    unsupportedReasons: [],
  };

  if (!Array.isArray(memorySnapshots)) return summary;

  const supported = [];
  const unsupportedReasons = new Set();
  for (const entry of memorySnapshots) {
    const snapshot = entry?.snapshot;
    if (snapshot?.ok === true) {
      summary.supportedSnapshots += 1;
      supported.push(snapshot);
      continue;
    }

    const reason =
      typeof snapshot?.reason === 'string' ? snapshot.reason : 'unknown';
    unsupportedReasons.add(reason);
    if (reason === 'capture-failed') {
      summary.captureFailedSnapshots += 1;
    } else {
      summary.unsupportedSnapshots += 1;
    }
  }

  const first = supported[0];
  const last = supported.at(-1);
  if (first?.process && last?.process) {
    summary.firstRssBytes = numberOrNull(first.process.rssBytes);
    summary.lastRssBytes = numberOrNull(last.process.rssBytes);
    summary.firstHeapUsedBytes = numberOrNull(first.process.heapUsedBytes);
    summary.lastHeapUsedBytes = numberOrNull(last.process.heapUsedBytes);
    if (summary.firstRssBytes !== null && summary.lastRssBytes !== null) {
      summary.rssDeltaBytes = summary.lastRssBytes - summary.firstRssBytes;
    }
    if (summary.firstHeapUsedBytes !== null && summary.lastHeapUsedBytes !== null) {
      summary.heapUsedDeltaBytes =
        summary.lastHeapUsedBytes - summary.firstHeapUsedBytes;
    }
  }

  summary.unsupportedReasons = [...unsupportedReasons].sort();
  summary.footprint = summarizeSmokeFootprint(memorySnapshots);
  return summary;
}

export async function collectDesktopSmokePerformance(
  filePath = DEFAULT_DESKTOP_SMOKE_PERFORMANCE_PATH
) {
  const resolvedPath = path.resolve(filePath);
  if (!(await pathExists(resolvedPath))) {
    return {
      source: 'desktop-smoke',
      path: resolvedPath,
      available: false,
      reason: 'missing-desktop-smoke-performance',
    };
  }

  let payload;
  try {
    payload = JSON.parse(await readFile(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Desktop smoke performance artifact is not valid JSON at ${resolvedPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error }
    );
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error(
      `Desktop smoke performance artifact must be a JSON object at ${resolvedPath}.`
    );
  }

  const firstRunTimings = {};
  if (payload.firstRunTimings && typeof payload.firstRunTimings === 'object') {
    for (const [language, value] of Object.entries(payload.firstRunTimings)) {
      const timing = normalizeTimingRecord(value);
      if (timing) {
        firstRunTimings[language] = timing;
      }
    }
  }

  return {
    source: 'desktop-smoke',
    path: resolvedPath,
    available: true,
    generatedAt:
      typeof payload.generatedAt === 'string' ? payload.generatedAt : null,
    artifactDir:
      typeof payload.artifactDir === 'string' ? payload.artifactDir : null,
    launcherToSmokeReadyMs: numberOrNull(payload.launcherToSmokeReadyMs),
    firstEditorInteractionWallTimeMs: numberOrNull(
      payload.firstEditorInteractionWallTimeMs
    ),
    totalSmokeWallTimeMs: numberOrNull(payload.totalSmokeWallTimeMs),
    firstRunTimings,
    packaged: payload.packaged === true,
    memory: summarizeSmokeMemorySnapshots(payload.memorySnapshots),
  };
}

function memoryViolation(actual, max, message) {
  return {
    target: 'desktop-smoke',
    category: 'memory',
    metric: 'peakFootprintWithoutGpu',
    actual,
    max,
    message: `desktop-smoke.memory.peakFootprintWithoutGpu ${message}`,
  };
}

/**
 * Compare the packaged smoke's peak non-GPU footprint with its budget. Only
 * the macOS packaged smoke measures footprint, so --memory requires that
 * artifact and fails closed when the measurement or the budget is missing.
 */
export function compareWithMemoryBudget(runtime, baseline) {
  if (!runtime?.available) {
    return [memoryViolation(0, Number.NaN, `was not measured: ${runtime?.reason ?? 'missing desktop smoke artifact'}`)];
  }
  if (!runtime.packaged) {
    return [memoryViolation(0, Number.NaN, 'was not measured: the smoke artifact is not from a packaged app')];
  }
  const footprint = runtime.memory?.footprint;
  if (!footprint?.available) {
    return [memoryViolation(0, Number.NaN, 'was not measured: no snapshot has a footprint for every process')];
  }
  const max = baseline?.memoryBudgets?.desktopSmoke?.peakFootprintWithoutGpu?.maxBytes;
  if (!Number.isFinite(max) || max <= 0) {
    return [
      memoryViolation(
        footprint.peakWithoutGpuBytes,
        Number.NaN,
        'has no budget in the baseline; set it with pnpm run performance:baseline --memory'
      ),
    ];
  }
  if (footprint.peakWithoutGpuBytes > max) {
    return [
      memoryViolation(
        footprint.peakWithoutGpuBytes,
        max,
        `${footprint.peakWithoutGpuBytes} exceeds ${max} (peak at ${footprint.peakLabel ?? 'an unlabeled snapshot'})`
      ),
    ];
  }
  return [];
}

export function deriveMemoryBudget(runtime) {
  const footprint = runtime?.available && runtime.packaged ? runtime.memory?.footprint : null;
  if (!footprint?.available) {
    throw new Error(
      'Cannot set the memory budget without a packaged desktop smoke artifact that measured footprint. Run pnpm run smoke:desktop:packaged on macOS first.'
    );
  }
  return {
    desktopSmoke: {
      peakFootprintWithoutGpu: {
        baselineBytes: footprint.peakWithoutGpuBytes,
        maxBytes: Math.ceil(footprint.peakWithoutGpuBytes * MEMORY_BUDGET_HEADROOM),
      },
    },
  };
}

export async function buildPerformanceReport({
  baselinePath = DEFAULT_BASELINE_PATH,
  desktopSmokePerformancePath = DEFAULT_DESKTOP_SMOKE_PERFORMANCE_PATH,
  targets = DEFAULT_TARGETS,
  check = false,
  requireAllTargets = false,
  memory = false,
} = {}) {
  const measurements = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    targets: [],
  };

  for (const target of targets) {
    measurements.targets.push(await collectBuildTarget(target));
  }

  let baseline = null;
  if (await pathExists(baselinePath)) {
    baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
    validateBaseline(baseline);
  } else if (check) {
    throw new Error(`Performance baseline missing at ${baselinePath}.`);
  }

  const budgets = baseline?.budgets ?? deriveBudgetsFromMeasurements(measurements);
  const violations = baseline
    ? compareWithBudgets(measurements, baseline, { requireAllTargets })
    : [];
  const warnings = baseline ? findBudgetSlack(measurements, baseline) : [];
  const runtimeObservability = await collectDesktopSmokePerformance(
    desktopSmokePerformancePath
  );
  if (memory && check) {
    violations.push(...compareWithMemoryBudget(runtimeObservability, baseline));
  }

  return {
    schemaVersion: measurements.schemaVersion,
    generatedAt: measurements.generatedAt,
    targets: measurements.targets,
    measurements: measurements.targets,
    budgets,
    violations,
    warnings,
    runtimeObservability,
    baselinePath,
  };
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function renderConsoleTable(report) {
  const lines = [];
  lines.push('Lingua performance report');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push('');

  for (const target of report.targets) {
    lines.push(`${target.label} (${target.id})`);
    if (!target.available) {
      lines.push(`  unavailable: ${target.reason}`);
      lines.push('');
      continue;
    }
    lines.push('  category  files       raw      gzip');
    for (const category of CATEGORY_ORDER) {
      const total = target.categories[category];
      lines.push(
        `  ${category.padEnd(8)} ${String(total.files).padStart(5)} ${formatBytes(total.bytes).padStart(9)} ${formatBytes(total.gzipBytes).padStart(9)}`
      );
    }
    lines.push('');
  }

  const runtime = report.runtimeObservability;
  lines.push('Runtime observability (desktop-smoke)');
  if (!runtime?.available) {
    lines.push(`  unavailable: ${runtime?.reason ?? 'missing-runtime-artifact'}`);
  } else {
    lines.push(`  launch to smoke-ready: ${formatMs(runtime.launcherToSmokeReadyMs)}`);
    lines.push(
      `  first editor interaction: ${formatMs(runtime.firstEditorInteractionWallTimeMs)}`
    );
    lines.push(`  total smoke wall time: ${formatMs(runtime.totalSmokeWallTimeMs)}`);
    for (const [language, timing] of Object.entries(runtime.firstRunTimings)) {
      lines.push(
        `  first ${language} run: ${formatMs(timing.executionWallTimeMs)} wall, ${formatMs(timing.runnerExecutionTimeMs)} runner`
      );
    }
    lines.push(
      `  memory snapshots: ${runtime.memory.supportedSnapshots}/${runtime.memory.totalSnapshots} supported, RSS delta ${formatBytes(runtime.memory.rssDeltaBytes)}`
    );
    const footprint = runtime.memory.footprint;
    lines.push(
      footprint?.available
        ? `  peak footprint without GPU: ${formatBytes(footprint.peakWithoutGpuBytes)} at ${footprint.peakLabel}`
        : '  footprint: not measured on this platform'
    );
  }
  lines.push('');

  if (report.warnings?.length > 0) {
    lines.push('Budget warnings:');
    for (const warning of report.warnings) {
      lines.push(`- ${warning.message}`);
    }
  }

  if (report.violations.length === 0) {
    lines.push('Budget result: pass');
  } else {
    lines.push('Budget result: fail');
    for (const violation of report.violations) {
      lines.push(`- ${violation.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# Lingua Performance Report');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push('');

  for (const target of report.targets) {
    lines.push(`## ${target.label}`);
    lines.push('');
    if (!target.available) {
      lines.push(`Unavailable: ${target.reason}.`);
      lines.push('');
      continue;
    }
    lines.push('| Category | Files | Raw | Gzip |');
    lines.push('|---|---:|---:|---:|');
    for (const category of CATEGORY_ORDER) {
      const total = target.categories[category];
      lines.push(
        `| ${category} | ${total.files} | ${formatBytes(total.bytes)} | ${formatBytes(total.gzipBytes)} |`
      );
    }
    lines.push('');
    lines.push('Largest assets:');
    for (const asset of target.assets.slice(0, 10)) {
      lines.push(
        `- ${asset.path} (${asset.category}) - ${formatBytes(asset.bytes)} raw, ${formatBytes(asset.gzipBytes)} gzip`
      );
    }
    lines.push('');
  }

  const runtime = report.runtimeObservability;
  lines.push('## Runtime Observability');
  lines.push('');
  if (!runtime?.available) {
    lines.push(`Unavailable: ${runtime?.reason ?? 'missing-runtime-artifact'}.`);
    lines.push('');
  } else {
    lines.push(`Source: \`${runtime.path}\``);
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|---|---:|');
    lines.push(`| Launch to smoke-ready | ${formatMs(runtime.launcherToSmokeReadyMs)} |`);
    lines.push(
      `| First editor interaction | ${formatMs(runtime.firstEditorInteractionWallTimeMs)} |`
    );
    lines.push(`| Total smoke wall time | ${formatMs(runtime.totalSmokeWallTimeMs)} |`);
    lines.push(`| Supported memory snapshots | ${runtime.memory.supportedSnapshots}/${runtime.memory.totalSnapshots} |`);
    lines.push(`| RSS delta | ${formatBytes(runtime.memory.rssDeltaBytes)} |`);
    lines.push(
      `| Heap used delta | ${formatBytes(runtime.memory.heapUsedDeltaBytes)} |`
    );
    const footprint = runtime.memory.footprint;
    lines.push(
      `| Peak footprint without GPU | ${
        footprint?.available
          ? `${formatBytes(footprint.peakWithoutGpuBytes)} (${footprint.peakLabel})`
          : 'not measured'
      } |`
    );
    lines.push('');
    if (footprint?.available) {
      lines.push('| Snapshot | Total | Without GPU | GPU |');
      lines.push('|---|---:|---:|---:|');
      for (const sample of footprint.samples) {
        lines.push(
          `| ${sample.label ?? 'n/a'} | ${formatBytes(sample.totalBytes)} | ${formatBytes(sample.withoutGpuBytes)} | ${formatBytes(sample.byType.GPU ?? 0)} |`
        );
      }
      lines.push('');
    }
    lines.push('| Runtime | Wall | Runner |');
    lines.push('|---|---:|---:|');
    for (const [language, timing] of Object.entries(runtime.firstRunTimings)) {
      lines.push(
        `| ${language} | ${formatMs(timing.executionWallTimeMs)} | ${formatMs(timing.runnerExecutionTimeMs)} |`
      );
    }
    if (Object.keys(runtime.firstRunTimings).length === 0) {
      lines.push('| n/a | n/a | n/a |');
    }
    lines.push('');
  }

  if (report.warnings?.length > 0) {
    lines.push('## Budget Warnings');
    lines.push('');
    for (const warning of report.warnings) {
      lines.push(`- ${warning.message}`);
    }
    lines.push('');
  }

  lines.push('## Budget Result');
  lines.push('');
  if (report.violations.length === 0) {
    lines.push('Pass.');
  } else {
    lines.push('Fail.');
    for (const violation of report.violations) {
      lines.push(`- ${violation.message}`);
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/**
 * Refresh the budgets of every target that was measured and keep the rest
 * from the existing baseline. A web-only refresh on a laptop without a
 * desktop renderer build used to overwrite the whole file, which is why
 * nobody re-baselined after the Monaco split and the initial gate sat at
 * twice the real size for a month. Merging makes the cheap refresh safe.
 */
export function createBaseline(report, existingBaseline = null, { memory = false } = {}) {
  const sameOriginTargets = report.targets.filter(isSameOriginRuntimeShape);
  if (sameOriginTargets.length > 0) {
    throw new Error(
      `Refusing to write a baseline from a same-origin runtime build (${sameOriginTargets
        .map((target) => target.id)
        .join(', ')}). Rebuild without LINGUA_WEB_RUNTIME_SAME_ORIGIN first.`
    );
  }
  const refreshed = deriveBudgetsFromMeasurements(report);
  const lastRefresh = { ...(existingBaseline?.lastRefresh ?? {}) };
  if (typeof existingBaseline?.generatedAt === 'string') {
    for (const targetId of Object.keys(existingBaseline?.budgets ?? {})) {
      if (!(targetId in lastRefresh)) {
        lastRefresh[targetId] = existingBaseline.generatedAt;
      }
    }
  }
  for (const targetId of Object.keys(refreshed)) {
    lastRefresh[targetId] = report.generatedAt;
  }
  if (memory) lastRefresh.desktopMemory = report.generatedAt;
  const memoryBudgets = memory
    ? deriveMemoryBudget(report.runtimeObservability)
    : existingBaseline?.memoryBudgets;
  return {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    note: 'Generated by pnpm run performance:baseline. Budgets use current measurements plus per-category headroom; targets without a build output keep their previous budgets.',
    lastRefresh,
    budgets: { ...(existingBaseline?.budgets ?? {}), ...refreshed },
    ...(memoryBudgets ? { memoryBudgets } : {}),
  };
}

export function assertAllTargetsAvailable(report) {
  const missingTargets = report.targets.filter((target) => !target.available);
  if (missingTargets.length === 0) return;

  throw new Error(
    `Cannot refresh performance baseline because build output is missing for: ${missingTargets
      .map((target) => target.id)
      .join(', ')}. Run the matching builds first.`
  );
}

function parseArgs(argv) {
  return {
    check: argv.includes('--check'),
    writeBaseline: argv.includes('--write-baseline'),
    requireAllTargets: argv.includes('--require-all-targets'),
    memory: argv.includes('--memory'),
    failOnSlack: argv.includes('--fail-on-slack'),
    targetIds:
      argv
        .find((arg) => arg.startsWith('--target='))
        ?.slice('--target='.length)
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean) ?? [],
    outputDir:
      argv.find((arg) => arg.startsWith('--output-dir='))?.slice('--output-dir='.length) ??
      DEFAULT_OUTPUT_DIR,
    baselinePath:
      argv.find((arg) => arg.startsWith('--baseline='))?.slice('--baseline='.length) ??
      DEFAULT_BASELINE_PATH,
    desktopSmokePerformancePath:
      argv
        .find((arg) => arg.startsWith('--desktop-smoke-performance='))
        ?.slice('--desktop-smoke-performance='.length) ??
      DEFAULT_DESKTOP_SMOKE_PERFORMANCE_PATH,
  };
}

async function writeReportArtifacts(report, outputDir) {
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    path.join(outputDir, 'performance-report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );
  await writeFile(
    path.join(outputDir, 'performance-report.md'),
    renderMarkdownReport(report),
    'utf8'
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const baselinePath = path.resolve(options.baselinePath);
  const report = await buildPerformanceReport({
    baselinePath,
    desktopSmokePerformancePath: path.resolve(options.desktopSmokePerformancePath),
    // --memory checks the packaged desktop smoke alone; the bundle budgets run in their own jobs.
    targets: options.memory
      ? []
      : selectTargets(DEFAULT_TARGETS, options.targetIds, {
          requireAllTargets: options.requireAllTargets,
          requireSelectedTargets: options.check,
        }),
    check: options.check,
    requireAllTargets: options.requireAllTargets,
    memory: options.memory,
  });

  if (options.writeBaseline) {
    if (options.requireAllTargets || options.targetIds.length > 0) {
      assertAllTargetsAvailable(report);
    }
    let existingBaseline = null;
    if (await pathExists(baselinePath)) {
      existingBaseline = JSON.parse(await readFile(baselinePath, 'utf8'));
      validateBaseline(existingBaseline);
    }
    const baseline = createBaseline(report, existingBaseline, { memory: options.memory });
    await mkdir(path.dirname(path.resolve(options.baselinePath)), { recursive: true });
    await writeFile(
      path.resolve(options.baselinePath),
      `${JSON.stringify(baseline, null, 2)}\n`,
      'utf8'
    );
  }

  await writeReportArtifacts(report, path.resolve(options.outputDir));
  process.stdout.write(renderConsoleTable(report));

  if (options.check && report.violations.length > 0) {
    process.exitCode = 1;
  }
  if (options.check && options.failOnSlack && report.warnings.length > 0) {
    process.exitCode = 1;
  }
}

if (isDirectInvocation(import.meta.url)) {
  main().catch((error) => {
    // Preserve the stack trace so CI logs surface the failing line, not
    // just the message. Falls back to the message when stack is missing
    // (non-Error throws) and to String(error) for non-Error values.
    if (error instanceof Error) {
      console.error(error.stack ?? error.message);
    } else {
      console.error(String(error));
    }
    process.exitCode = 1;
  });
}
