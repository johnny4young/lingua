import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';

const healthContract = JSON.parse(readFileSync('.lingua/http/health.json', 'utf8'));
const quoteContract = JSON.parse(readFileSync('.lingua/http/quote.json', 'utf8'));
assert.equal(healthContract.assertions.length, 3);
assert.equal(quoteContract.assertions.length, 4);

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const addr = probe.address();
    probe.close(err => (err ? reject(err) : resolve(addr.port)));
  });
});

const child = spawn(process.execPath, ['server.mjs'], {
  env: { ...process.env, BENCH_PORT: String(port) },
  stdio: 'ignore',
});

// Every request is bounded and a SIGTERM from the harness stops the server, so no run leaves one listening.
const REQUEST_TIMEOUT_MS = 5000;
const get = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
process.once('SIGTERM', () => {
  child.kill('SIGKILL');
  process.exit(143);
});

async function waitReady() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await get(`http://127.0.0.1:${port}/api/health`);
      if (res.status > 0) return;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error('server did not start');
}

try {
  await waitReady();
  const h = await get(`http://127.0.0.1:${port}/api/health`);
  assert.equal(h.status, 200);
  assert.equal(h.headers.get('x-service-version'), '2.0');
  assert.equal((await h.json()).ok, true);

  const q = await get(`http://127.0.0.1:${port}/api/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'demo-local-key' },
    body: JSON.stringify({ subtotal: 100, taxRate: 0.0825 }),
  });
  assert.equal(q.status, 200);
  assert.match(q.headers.get('cache-control') ?? '', /no-store/i);
  assert.deepEqual(await q.json(), { currency: 'USD', total: 108.25 });

  const q2 = await get(`http://127.0.0.1:${port}/api/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'demo-local-key' },
    body: JSON.stringify({ subtotal: 33.33, taxRate: 0.075 }),
  });
  assert.equal(q2.status, 200);
  assert.deepEqual(await q2.json(), { currency: 'USD', total: 35.83 });
  console.log('ok');
} finally {
  child.kill('SIGTERM');
}
