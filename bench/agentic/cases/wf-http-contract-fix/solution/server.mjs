import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? '__BENCH_PORT__');
const expectedKey = process.env.API_KEY ?? 'demo-local-key';

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/health') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-service-version': '2.0',
    });
    res.end(JSON.stringify({ ok: true, status: 'up' }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/quote') {
    if (req.headers['x-api-key'] !== expectedKey) {
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const subtotal = Number(body.subtotal ?? 0);
    const taxRate = Number(body.taxRate ?? 0);
    const total = Number((subtotal * (1 + taxRate)).toFixed(2));
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ currency: 'USD', total }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
