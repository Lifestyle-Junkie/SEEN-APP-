// Local, token-protected bridge from SEEN's Railway API to Ollama on this PC.
// Run with Node.js 18+: SEEN_OLLAMA_GATEWAY_TOKEN=<long-random-secret> node server/local-ollama-gateway.mjs
// This binds only to localhost. Cloudflare Tunnel should forward to http://localhost:8787.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const token = process.env.SEEN_OLLAMA_GATEWAY_TOKEN || '';
const port = Number(process.env.SEEN_OLLAMA_GATEWAY_PORT || 8787);
const ollamaUrl = (process.env.OLLAMA_LOCAL_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');

if (token.length < 32) {
  console.error('Set SEEN_OLLAMA_GATEWAY_TOKEN to a random secret of at least 32 characters.');
  process.exit(1);
}

function authorized(value = '') {
  const match = value.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/api/chat') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Not found' }));
  }
  if (!authorized(req.headers.authorization)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }
  if (!String(req.headers['content-type'] || '').includes('application/json')) {
    res.writeHead(415, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'JSON required' }));
  }

  let body = '';
  for await (const chunk of req) {
    body += chunk.toString('utf8');
    if (Buffer.byteLength(body, 'utf8') > 8_000_000) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Request too large' }));
    }
  }

  try {
    const upstream = await fetch(ollamaUrl + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(120_000)
    });
    const responseBody = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store'
    });
    res.end(responseBody);
  } catch (error) {
    console.error('Ollama bridge upstream error:', error.name || 'Error');
    res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Local Ollama is unavailable or timed out.' }));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('SEEN Ollama token gateway listening on http://127.0.0.1:' + port);
  console.log('Only POST /api/chat with the configured bearer token is forwarded.');
});
