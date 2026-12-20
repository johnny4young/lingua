import { readFileSync } from 'node:fs';
import { settleOrder } from './src/settlement.js';
import { formatSettlementReport } from './src/report.js';

const inputPath = process.argv[2] ?? 'data/sample-order.json';
const raw = readFileSync(inputPath, 'utf8');
const order = JSON.parse(raw);
const settlement = settleOrder(order);
console.log(formatSettlementReport(settlement));
if (settlement.reconciliationDeltaCents !== 0) {
  process.exitCode = 1;
}
