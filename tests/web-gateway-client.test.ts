import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebGatewayClient } from '../src/web-search/gateway-client.ts';

test('strict gateway GET/POST, status, correlation and cancellation', async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new WebGatewayClient(address.port);
  let status = 200;
  let body = '{}';
  let path = '';
  let input = '';
  let includeId = true;
  server.on('request', async (req, res) => {
    path = req.method + ' ' + req.url;
    assert.equal(req.headers.origin, undefined);
    assert.equal(req.headers['sec-fetch-site'], undefined);
    if (req.url === '/search?q=park') return;
    input = '';
    for await (const chunk of req) input += String(chunk);
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(includeId ? { 'x-request-id': 'test-id' } : {}),
      'retry-after': '9',
    });
    res.end(body);
  });
  body = '{"ok":true,"service":"wrong"}';
  assert.equal((await client.health()).ok, false);
  body = '{"ok":true,"service":"llm-framework-web-access"}';
  assert.equal((await client.health()).ok, true);
  includeId = false;
  assert.equal((await client.health()).ok, false);
  includeId = true;
  body = '{"results":[],"withheld":0}';
  const reply = await client.search(' a & b ');
  assert.ok(reply.ok);
  assert.equal(reply.gatewayRequestId, 'test-id');
  assert.equal(path, 'GET /search?q=a+%26+b');
  body = '{"blocked":false,"score":0.5,"backend":"cpu","windowsScanned":1}';
  assert.ok((await client.scan('mail')).ok);
  assert.equal(path, 'POST /scan');
  assert.equal(input, '{"text":"mail"}');
  for (const invalid of [
    '{',
    '{}',
    body.replace('cpu', 'cuda'),
    body.replace('0.5', '1.1'),
    body.replace('{', '{"extra":1,'),
  ]) {
    body = invalid;
    assert.equal((await client.scan('test')).ok, false);
  }
  for (status of [400, 403, 404, 405, 413, 422, 429, 500, 502, 503, 504]) {
    body = '{"error":"secret"}';
    const error = await client.page('10000000-0000-4000-8000-000000000001');
    assert.equal(error.status, status);
    assert.equal(error.ok, false);
    assert.doesNotMatch(JSON.stringify(error), /secret/);
    if (status === 429) assert.equal(error.retryAfter, 9);
  }
  status = 422;
  for (const message of [
    'Page withheld: prompt-injection screening flagged it.',
    'Page has no readable text.',
    'Page withheld: too long to screen.',
  ]) {
    body = JSON.stringify({ error: message });
    const blocked = await client.page('10000000-0000-4000-8000-000000000001');
    assert.ok(!blocked.ok);
    assert.equal(blocked.message, message);
  }
  const abort = new AbortController();
  const seen = once(server, 'request');
  const pending = client.search('park', abort.signal);
  const [, response] = await seen;
  const closed = once(response, 'close');
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await closed;
  await assert.rejects(client.search('park', abort.signal), { name: 'AbortError' });
});
