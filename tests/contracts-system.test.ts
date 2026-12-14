import test from 'node:test';
import assert from 'node:assert/strict';
import { ActiveStatusRunSchema, DashboardHealthSchema, WebHealthResponseSchema } from '@siftkit/contracts';

test('health requires runtimeRoot', () => {
  assert.throws(() => DashboardHealthSchema.parse({ ok: true }));
});

test('WebHealthResponseSchema exposes only gateway availability', () => {
  assert.deepEqual(WebHealthResponseSchema.parse({ available: true }), { available: true });
  assert.throws(() => WebHealthResponseSchema.parse({ available: true, service: 'legacy' }));
});

test('ActiveStatusRunSchema requires request identity and operational timing', () => {
  const parsed = ActiveStatusRunSchema.parse({
    requestId: 'request-a',
    statusPath: 'C:/runtime/status.txt',
    taskKind: 'chat',
    startedAtUtc: '2026-08-02T18:52:53.000Z',
    currentStepStartedAtUtc: '2026-08-02T18:52:54.000Z',
    stepCount: 2,
    chunkIndex: null,
    chunkTotal: null,
  });
  assert.equal(parsed.requestId, 'request-a');
  assert.throws(() => ActiveStatusRunSchema.parse({ statusPath: 'x' }));
});
