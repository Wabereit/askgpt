/**
 * Minimal mock of the AskGPT relay for tests. Listens on an
 * ephemeral 127.0.0.1 port; tests switch `state.mode` to simulate the
 * relay contract: ok / busy (409) / timeout (504) / invalid (400) / hang.
 */
import http from 'node:http';

export async function startMockRelay() {
  const state = {
    mode: 'ok',
    healthStatus: 200,
    healthBody: { ok: true, service: 'chatgpt-commander-relay', page: 'ready' },
    requests: [],
    replyText: (text) => `echo:${text}`,
    conversationId: undefined,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = undefined;
      }
      state.requests.push({ method: req.method, url: req.url, body, raw });

      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(state.healthStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(state.healthBody));
        return;
      }
      if (req.method === 'POST' && req.url === '/ask') {
        if (state.mode === 'hang') {
          // Keep the connection open: the client-side timeout must fire.
          return;
        }
        if (state.mode === 'busy') {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'another ask is in flight' }));
          return;
        }
        if (state.mode === 'timeout') {
          res.writeHead(504, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'ChatGPT did not answer before timeoutSec' }));
          return;
        }
        if (state.mode === 'invalid') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'text must be a non-empty string' }));
          return;
        }
        if (state.mode === 'bad') {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('relay exploded');
          return;
        }
        if (state.mode === 'badpayload') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        const payload = { ok: true, text: state.replyText(body?.text ?? '') };
        if (state.conversationId !== undefined) payload.conversationId = state.conversationId;
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Return a local URL on which nothing is listening. */
export async function deadBaseUrl() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}
