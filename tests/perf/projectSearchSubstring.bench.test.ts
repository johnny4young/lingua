/**
 * Substring search latency defense (pure-JS mirror of the fallback scan).
 *
 * The production search handler now lives in
 * `src/main/ipc/fs/projectTextSearch.ts` (ripgrep primary with a JS fallback
 * that splits lines and runs `indexOf` per line — pure substring, no regex).
 * This benchmark mirrors that pure-JS substring + per-file/total match-cap
 * scan without depending on Electron, and measures best-of-3 `process.cpuUsage()`
 * so concurrent Vitest workers do not trip a wall-clock false positive while
 * algorithmic regressions (e.g. per-line regex or quadratic scanning) still
 * exceed the CPU budget.
 */

import { mkdtemp, rm, writeFile, readFile, readdir, stat as statAsync } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const FILE_COUNT = 200;
const LINES_PER_FILE = 80;
const SAMPLE_RUNS = 3;
// Baseline CPU time is ~2–4 ms locally; 40 ms (60 ms CI) keeps ample headroom
// against noise while still catching quadratic/regex regressions (~45+ ms).
const BUDGET_MS = process.env.CI === 'true' ? 60 : 40;

function measureCpuMs(start: NodeJS.CpuUsage): number {
  const elapsed = process.cpuUsage(start);
  return (elapsed.user + elapsed.system) / 1_000;
}

let workDir = '';

async function buildFixture(): Promise<void> {
  workDir = await mkdtemp(path.join(tmpdir(), 'lingua-search-bench-'));
  for (let i = 0; i < FILE_COUNT; i += 1) {
    const lines: string[] = [];
    for (let l = 0; l < LINES_PER_FILE; l += 1) {
      // Sprinkle the needle on ~1 in 8 lines so the search has
      // realistic hits + misses.
      if (l % 8 === 0) {
        lines.push(`// TODO: review function helper-${i}-${l}`);
      } else {
        lines.push(`const value_${i}_${l} = "lorem ipsum dolor sit amet";`);
      }
    }
    await writeFile(
      path.join(workDir, `file-${i}.ts`),
      lines.join('\n'),
      'utf-8'
    );
  }
}

interface Match {
  line: number;
  column: number;
}

// Pure-JS mirror of the substring + budgets algorithm in
// `fs:searchInFiles`. Kept inline so the bench tests the same
// algorithmic shape without depending on Electron's ipcMain.
async function runSubstringSearch(rootDir: string, needle: string): Promise<number> {
  const maxMatchesPerFile = 20;
  const maxTotalMatches = 500;
  const maxFileSize = 1_000_000;
  let totalMatches = 0;
  const NUL = String.fromCharCode(0);

  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (totalMatches >= maxTotalMatches) break;
    if (!entry.isFile()) continue;
    const filePath = path.join(rootDir, entry.name);
    const info = await statAsync(filePath);
    if (info.size > maxFileSize) continue;
    const content = await readFile(filePath, 'utf-8');
    if (content.slice(0, 1024).includes(NUL)) continue;
    const fileMatches: Match[] = [];
    const lines = content.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      if (fileMatches.length >= maxMatchesPerFile) break;
      if (totalMatches + fileMatches.length >= maxTotalMatches) break;
      const haystack = lines[lineIndex]!.toLowerCase();
      const column = haystack.indexOf(needle);
      if (column === -1) continue;
      fileMatches.push({ line: lineIndex + 1, column: column + 1 });
    }
    totalMatches += fileMatches.length;
  }
  return totalMatches;
}

beforeAll(async () => {
  await buildFixture();
}, 30_000);

afterAll(async () => {
  if (workDir) {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

describe(`fs:searchInFiles substring bench — ${BUDGET_MS} ms CPU budget for 200 files`, () => {
  it('runs the substring scan over a 200-file fixture under budget', async () => {
    // Warm-up — let the filesystem page cache settle before measuring.
    await runSubstringSearch(workDir, 'todo');

    let bestCpuMs = Number.POSITIVE_INFINITY;
    let totalMatches = 0;
    for (let run = 0; run < SAMPLE_RUNS; run += 1) {
      const start = process.cpuUsage();
      totalMatches = await runSubstringSearch(workDir, 'todo');
      const cpuMs = measureCpuMs(start);
      if (cpuMs < bestCpuMs) bestCpuMs = cpuMs;
    }

    expect(totalMatches).toBeGreaterThan(0);
    expect(bestCpuMs).toBeLessThan(BUDGET_MS);
  });
});
