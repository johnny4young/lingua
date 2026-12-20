import { readFileSync } from 'node:fs';
import { runAudit } from './src/pipeline/audit.ts';
import type { AuditBlock } from './src/types.ts';

const blocks = JSON.parse(readFileSync(new URL('./data/blocks.json', import.meta.url), 'utf8')) as AuditBlock[];
const expected = JSON.parse(readFileSync(new URL('./data/expected-anomalies.json', import.meta.url), 'utf8')) as {
  flaggedIds: string[];
};

const started = Date.now();
const report = runAudit(blocks);
const elapsedMs = Date.now() - started;
console.log(JSON.stringify({ verifiedBlocks: report.verifiedBlocks, flaggedCount: report.flaggedIds.length, elapsedMs }));

if (JSON.stringify(report.flaggedIds) !== JSON.stringify(expected.flaggedIds)) {
  console.error(`actual:   ${JSON.stringify(report.flaggedIds)}`);
  console.error(`expected: ${JSON.stringify(expected.flaggedIds)}`);
  process.exitCode = 1;
}
