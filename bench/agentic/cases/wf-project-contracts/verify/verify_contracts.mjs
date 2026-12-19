import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const healthRaw = readFileSync('.lingua/http/health.json', 'utf8');
assert.ok(!healthRaw.includes('sk-live-'), 'literal secret must be removed');
const health = JSON.parse(healthRaw);
assert.equal(health.kind, 'lingua-http-request');
assert.equal(health.method, 'GET');
assert.ok(Array.isArray(health.headers));
assert.ok(
  health.headers.some(
    h => h.name.toLowerCase() === 'authorization' && h.enabled !== false && h.value.includes('{{API_TOKEN}}')
  )
);

const orders = JSON.parse(readFileSync('.lingua/http/orders.json', 'utf8'));
assert.equal(orders.kind, 'lingua-http-request');
assert.equal(orders.method, 'GET');
assert.ok(Array.isArray(orders.headers));
assert.ok(
  orders.headers.some(h => h.name.toLowerCase() === 'accept' && h.enabled !== false && h.value === 'application/json')
);
assert.ok(Array.isArray(orders.assertions));
assert.ok(
  orders.assertions.some(
    a => a.enabled !== false && a.source === 'status' && a.comparator === 'equals' && String(a.expected) === '200'
  )
);

const createItem = JSON.parse(readFileSync('.lingua/http/create-item.json', 'utf8'));
assert.equal(createItem.kind, 'lingua-http-request');
assert.equal(createItem.method, 'POST');
assert.equal(createItem.body?.kind, 'json');
const parsedBody = JSON.parse(createItem.body.content);
assert.deepEqual(parsedBody, { sku: 'A1', qty: 1 });

const sql = readFileSync('.lingua/sql/recent_orders.sql', 'utf8');
assert.match(sql, /SELECT\s+id\s*,\s*total\s+FROM\s+orders/i);
console.log('ok');
