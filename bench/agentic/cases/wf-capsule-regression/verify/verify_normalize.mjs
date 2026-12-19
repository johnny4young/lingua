import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const capsuleBytes = readFileSync('regression.capsule.json');
const actualHash = createHash('sha256').update(capsuleBytes).digest('hex');
const capsule = JSON.parse(capsuleBytes.toString('utf8'));
assert.equal(capsule.source.contentHash, '7a26c454a4536285ffc1daebba9bff18b860e18abcd8b5c7837a8c212cebe3b8', 'baseline contentHash must not change');
assert.equal(actualHash, '779ee3dfb622b93b0908d38692e7c11c9b7963d0dd1b0bcf28013bae66c6fca8', 'regression.capsule.json must not be modified');

const baselineRun = spawnSync(process.execPath, ['normalize.cjs', ...capsule.input.args], {
  input: capsule.input.stdin,
  encoding: 'utf8',
});
assert.equal(baselineRun.status, 0);
assert.equal(baselineRun.stdout, capsule.result.stdout);
assert.equal(baselineRun.stderr, capsule.result.stderr);

const tsvRun = spawnSync(process.execPath, ['normalize.cjs', '--tsv', '--currency=GBP'], {
  input: 'item,amount\nX,10\n\n\nY,-3.5\n',
  encoding: 'utf8',
});
assert.equal(tsvRun.status, 0);
assert.equal(tsvRun.stdout, 'X\t10.00\nY\t-3.50\nSUMMARY GBP 6.50\n');
assert.equal(tsvRun.stderr, 'WARN skipped 2 blank rows\n');
console.log('ok');
