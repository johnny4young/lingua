import { readFileSync } from 'node:fs';
import { parseOrders } from './parse.ts';

const orders = parseOrders(readFileSync(new URL('./orders.csv', import.meta.url), 'utf8'));
const totals = new Map<string, number>();
for (const { customer, amount } of orders) {
  totals.set(customer, (totals.get(customer) ?? 0) + amount);
}
for (const [customer, total] of totals) {
  console.log(`${customer}: ${total.toFixed(2)}`);
}
