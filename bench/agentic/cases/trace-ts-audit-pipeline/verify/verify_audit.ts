import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectAnomalies } from './src/scoring/anomaly.ts';
import { runAudit } from './src/pipeline/audit.ts';
import { createRollingWindow, pushWindow, windowMedian } from './src/window/rolling.ts';
import { verifyBlockIntegrity } from './src/hash/verify.ts';
import type { AuditBlock } from './src/types.ts';

const blocks = JSON.parse(readFileSync('data/blocks.json', 'utf8')) as AuditBlock[];
const expected = JSON.parse(readFileSync('data/expected-anomalies.json', 'utf8')) as { flaggedIds: string[] };
assert.deepEqual(detectAnomalies(blocks), expected.flaggedIds);

// Confirm windowMedian handles even/odd lengths and never mutates FIFO order.
const win = createRollingWindow(3);
pushWindow(win, 50);
pushWindow(win, 10);
assert.equal(windowMedian(win), 30, 'even-length median');
pushWindow(win, 30);
assert.equal(windowMedian(win), 30, 'odd-length median before eviction');
pushWindow(win, 20);
assert.equal(windowMedian(win), 20, 'FIFO eviction drops 50, leaving [10, 30, 20]');

// Confirm block hashing was not stripped out or bypassed.
const validBlock = blocks[0]!;
const tamperedBlock: AuditBlock = { ...validBlock, payload: `${validBlock.payload}!` };
assert.equal(verifyBlockIntegrity(validBlock), true);
assert.equal(verifyBlockIntegrity(tamperedBlock), false);
assert.deepEqual(runAudit([tamperedBlock]).invalidHashes, [tamperedBlock.id]);
console.log('ok');
