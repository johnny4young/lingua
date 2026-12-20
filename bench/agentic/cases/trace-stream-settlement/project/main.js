import { readNdjson } from './src/io/loader.js';
import { runSettlement } from './src/ledger/engine.js';
import { diffBalances } from './src/reporting/balances.js';
import { readFileSync } from 'node:fs';

const events = readNdjson(new URL('./data/events.ndjson', import.meta.url));
const expected = JSON.parse(readFileSync(new URL('./data/expected-merchants.json', import.meta.url), 'utf8'));
const actual = runSettlement(events);
const diffs = diffBalances(actual, expected);

console.log(JSON.stringify({ events: events.length, merchants: Object.keys(actual).length, diffCount: diffs.length }));
if (diffs.length > 0) {
  for (const line of diffs.slice(0, 10)) console.error(line);
  process.exitCode = 1;
}
