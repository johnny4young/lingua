import assert from 'node:assert/strict';
import { parseOrders } from './parse.ts';

const rows = parseOrders(
  'customer,amount\n"Acme, Inc.",300.00\nGlobex,1.5\n"Wayne ""WE"" Enterprises",500\n"Comma, Quote "" Co",2'
);
assert.deepEqual(rows, [
  { customer: 'Acme, Inc.', amount: 300 },
  { customer: 'Globex', amount: 1.5 },
  { customer: 'Wayne "WE" Enterprises', amount: 500 },
  { customer: 'Comma, Quote " Co', amount: 2 },
]);
console.log('ok');
