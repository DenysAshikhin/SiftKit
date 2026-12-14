import { mock } from 'node:test';

import { webGateway } from '../../src/web-search/gateway-client.ts';

export function mockWebGatewayForTests(): void {
  mock.method(webGateway, 'health', async () => ({
    ok: true,
    status: 200,
    gatewayRequestId: 'test-health',
    retryAfter: 0,
    data: { ok: true as const, service: 'llm-framework-web-access' as const },
  }));
  mock.method(webGateway, 'scan', async () => ({
    ok: true,
    status: 200,
    gatewayRequestId: 'test-scan',
    retryAfter: 0,
    data: { blocked: false, score: 0, backend: 'cpu' as const, windowsScanned: 1 },
  }));
}
