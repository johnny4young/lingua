import { readFileSync } from 'node:fs';
import { runBillingBatch } from './src/pipeline/batch.js';
import { diffSummaries } from './src/reporting/summary.js';

const tenants = JSON.parse(readFileSync(new URL('./data/tenants.json', import.meta.url), 'utf8'));
const invoices = JSON.parse(readFileSync(new URL('./data/invoices.json', import.meta.url), 'utf8'));
const expected = JSON.parse(readFileSync(new URL('./data/expected-summary.json', import.meta.url), 'utf8'));

const { summary } = runBillingBatch(tenants, invoices);
const diffs = diffSummaries(summary, expected);

console.log(JSON.stringify({ totalAmountDue: summary.totalAmountDue, invoiceCount: summary.invoiceCount, diffCount: diffs.length }));
if (diffs.length > 0) {
  for (const line of diffs.slice(0, 12)) console.error(line);
  process.exitCode = 1;
}
