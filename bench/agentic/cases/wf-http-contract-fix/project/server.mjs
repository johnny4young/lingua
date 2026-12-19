import { createServer } from 'node:http';

const port = Number(process.env.BENCH_PORT ?? '__BENCH_PORT__');

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/health') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-service-version': '1.0',
    });
    res.end(JSON.stringify({ status: 'up' }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/quote') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const subtotal = Number(body.subtotal ?? 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ currency: 'usd', total: Number(subtotal.toFixed(2)) }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
