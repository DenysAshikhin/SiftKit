import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveChatWebAvailability, requireScreenedChatMessage } from '../src/status-server/chat-admission.ts';
import { webGateway, type WebGatewayClient } from '../src/web-search/gateway-client.ts';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';

type HealthReply = Awaited<ReturnType<WebGatewayClient['health']>>;
type ScanReply = Awaited<ReturnType<WebGatewayClient['scan']>>;

const healthyHealth = (): HealthReply => ({
  ok: true,
  status: 200,
  gatewayRequestId: 'health-test',
  retryAfter: 0,
  data: { ok: true, service: 'llm-framework-web-access' },
});

const passingScan = (): ScanReply => ({
  ok: true,
  status: 200,
  gatewayRequestId: 'scan-test',
  retryAfter: 0,
  data: { blocked: false, score: 0.01, backend: 'cpu', windowsScanned: 1 },
});

test('chat web admission stays offline when the gateway health probe fails', async (t) => {
  assert.equal(await resolveChatWebAvailability(false), false);
  t.mock.method(webGateway, 'health', async () => ({ ...healthyHealth(), ok: false as const, message: 'unavailable' }));
  assert.equal(await resolveChatWebAvailability(true), false);
});

test('chat web admission accepts a healthy gateway', async (t) => {
  t.mock.method(webGateway, 'health', async () => healthyHealth());
  assert.equal(await resolveChatWebAvailability(true), true);
});

test('screening admission returns the fixed HTTP outcome before a message can run', async (t) => {
  const runtime = new IsolatedRuntime();
  runtime.start();
  t.after(() => runtime.close());
  const scan = t.mock.method(webGateway, 'scan', async () => passingScan());
  await requireScreenedChatMessage(true, 'private prompt');
  assert.equal(scan.mock.calls.length, 1);
});

test('disabled screening does not contact the gateway', async (t) => {
  const scan = t.mock.method(webGateway, 'scan', async () => passingScan());
  await requireScreenedChatMessage(false, 'offline prompt');
  assert.equal(scan.mock.calls.length, 0);
});
