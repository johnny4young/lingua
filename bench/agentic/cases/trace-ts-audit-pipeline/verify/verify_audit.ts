import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectAnomalies } from './src/scoring/anomaly.ts';
import { createRollingWindow, pushWindow, windowMedian } from './src/window/rolling.ts';
import { verifyBlockIntegrity } from './src/hash/verify.ts';
import type { AuditBlock } from './src/types.ts';

const blocks = JSON.parse(readFileSync('data/blocks.json', 'utf8')) as AuditBlock[];
const expected = JSON.parse(readFileSync('data/expected-anomalies.json', 'utf8')) as { flaggedIds: string[] };
assert.deepEqual(detectAnomalies(blocks), expected.flaggedIds);

// Confirm windowMedian never mutates FIFO order.
const win = createRollingWindow(3);
pushWindow(win, 50);
pushWindow(win, 10);
pushWindow(win, 30);
assert.equal(windowMedian(win), 30);
assert.deepEqual(win.values, [50, 10, 30]);
pushWindow(win, 20);
assert.deepEqual(win.values, [10, 30, 20]);

// Confirm block hashing was not stripped out.
assert.equal(verifyBlockIntegrity(blocks[0]!), true);
console.log('ok');
