import { createServer } from 'node:http';
import { once } from 'node:events';
import { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { WebGatewayClient } from '../../src/web-search/gateway-client.ts';

export async function gatewayFixture(t: TestContext) {
  const paths: string[] = [];
  const replies: { status: number; body: object }[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    const reply = replies.shift();
    res.writeHead(reply?.status ?? 500, {
      'content-type': 'application/json',
      'x-request-id': 'request-' + paths.length,
    });
    res.end(JSON.stringify(reply?.body ?? { error: 'Unexpected request' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { client: new WebGatewayClient(address.port), paths, replies };
}

export function source(index: number) {
  return {
    sourceId: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
    title: 'Example',
    url: 'https://example.org/' + index,
    snippet: 'lead only',
  };
}
