import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const SOURCES = ['status', 'header', 'body-json', 'response-time'];
const COMPARATORS = ['equals', 'not-equals', 'contains', 'exists', 'not-exists', 'less-than', 'greater-than'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// Every committed HTTP file must pass the same shape rules `lingua project check` applies, not only the files the task names.
for (const file of readdirSync('.lingua/http')) {
  const doc = JSON.parse(readFileSync(`.lingua/http/${file}`, 'utf8'));
  assert.equal(doc.kind, 'lingua-http-request', file);
  assert.equal(doc.schemaVersion, 1, `${file}: schemaVersion`);
  assert.ok(METHODS.includes(String(doc.method).toUpperCase()), `${file}: method`);
  assert.equal(typeof doc.url, 'string', `${file}: url`);
  assert.ok(Array.isArray(doc.headers ?? []), `${file}: headers`);
  for (const h of doc.headers ?? []) {
    assert.ok(typeof h?.name === 'string' && typeof h.value === 'string' && typeof h.enabled === 'boolean', `${file}: header shape`);
  }
  assert.ok(Array.isArray(doc.assertions ?? []), `${file}: assertions`);
  for (const a of doc.assertions ?? []) {
    assert.ok(
      typeof a?.id === 'string' &&
        SOURCES.includes(a.source) &&
        typeof a.path === 'string' &&
        COMPARATORS.includes(a.comparator) &&
        typeof a.expected === 'string' &&
        typeof a.enabled === 'boolean',
      `${file}: assertion shape`
    );
  }
  if (doc.body !== undefined) {
    assert.ok(typeof doc.body?.kind === 'string' && typeof doc.body.content === 'string', `${file}: body shape`);
  }
}

const healthRaw = readFileSync('.lingua/http/health.json', 'utf8');
assert.ok(!healthRaw.includes('hardcoded-local-demo'), 'literal secret must be removed');
const health = JSON.parse(healthRaw);
assert.equal(health.kind, 'lingua-http-request');
assert.equal(health.method, 'GET');
assert.ok(Array.isArray(health.headers));
assert.ok(
  health.headers.some(
    h => h.name.toLowerCase() === 'authorization' && h.enabled !== false && /^\S+ \{\{API_TOKEN\}\}$/u.test(h.value)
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
assert.match(sql, /^-- lingua-sql-v1\n/);
assert.match(sql, /SELECT\s+id\s*,\s*total\s+FROM\s+orders/i);
console.log('ok');
