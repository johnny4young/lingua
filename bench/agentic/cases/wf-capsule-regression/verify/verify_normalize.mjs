import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const capsuleBytes = readFileSync('regression.capsule.json');
const actualHash = createHash('sha256').update(capsuleBytes).digest('hex');
const capsule = JSON.parse(capsuleBytes.toString('utf8'));
assert.equal(capsule.source.contentHash, '18349a14347a9799fb6d90ade1778b6f662a275f55e0a04c784b9db766d62fd1', 'baseline contentHash must not change');
assert.equal(actualHash, 'fd49b16b9da8b18fc51a8b70073d763b82c35edb6308d1a386baaee4bc0cea24', 'regression.capsule.json must not be modified');

assert.equal(createHash('sha256').update(capsule.source.content).digest('hex'), capsule.source.contentHash, 'recorded source must match its hash');
const scratch = mkdtempSync(path.join(tmpdir(), 'wf-capsule-'));
try {
  const recordedFile = path.join(scratch, 'recorded.cjs');
  writeFileSync(recordedFile, capsule.source.content);
  const recordedRun = spawnSync(process.execPath, [recordedFile, ...capsule.input.args], {
    input: capsule.input.stdin,
    encoding: 'utf8',
  });
  assert.equal(recordedRun.stderr, capsule.result.stderr, 'recorded source must replay');
  assert.equal(recordedRun.stdout, capsule.result.stdout);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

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
