import { readFileSync } from 'node:fs';
import { runPipeline } from './src/pipeline/run.js';
import { diffReports } from './src/reporting/compare.js';

const expected = JSON.parse(readFileSync(new URL('./data/expected-report.json', import.meta.url), 'utf8'));
const actual = await runPipeline();
const diffs = diffReports(actual, expected);
console.log(JSON.stringify({ watermark: actual.watermark, count: actual.count, diffCount: diffs.length }));
if (diffs.length > 0) {
  for (const d of diffs) console.error(d);
  process.exitCode = 1;
}
