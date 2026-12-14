import { makeProcessor } from './helpers/tool-action-processor.ts';
import { webGateway } from '../src/web-search/gateway-client.ts';
import { normalizeRepoSearchMockCommandResults } from '../src/status-server/repo-search-request-normalizers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';
import { getRuntimeLogsPath } from '../src/config/paths.ts';
import { gatewayFixture } from './helpers/web-gateway.ts';
import { screenText } from '../src/web-search/screening.ts';

test('external scan uses server verdict, fails closed and logs metadata without content', async (t) => {
  const runtime = new IsolatedRuntime();
  runtime.start();
  t.after(() => runtime.close());
  const { client, replies, paths } = await gatewayFixture(t);
  const context = { operationId: 'operation-1', toolCallId: 'call-1', kind: 'external' } as const;
  const body = { blocked: false, score: 0.5, backend: 'cpu', windowsScanned: 2 };
  replies.push(
    { status: 200, body },
    { status: 200, body: { ...body, blocked: true } },
    { status: 413, body: { error: 'too long' } },
    { status: 503, body: { error: 'private' } },
    { status: 200, body: { ...body, score: 2 } },
  );
  for (const expected of ['pass', 'blocked', 'blocked', 'unavailable', 'unavailable']) {
    assert.equal(await screenText('secret message', context, undefined, client), expected);
  }
  assert.equal(await screenText('a'.repeat(100001), context, undefined, client), 'blocked');
  assert.equal(paths.length, 5);
  const dir = join(getRuntimeLogsPath(), 'screening');
  const file = readdirSync(dir)[0];
  assert.ok(file);
  const log = readFileSync(join(dir, file), 'utf8');
  assert.match(log, /"gatewayRequestId":"request-1"/);
  assert.match(log, /"toolCallId":"call-1"/);
  assert.match(log, /"backend":"cpu"/);
  assert.doesNotMatch(log, /secret|private/);
});
test('submitted external results keep their provenance and pending identity through normalization', () => {
  const submitted = { stdout: 'secret', source: 'external', toolCallId: 'pending' };
  const result = normalizeRepoSearchMockCommandResults({ command: submitted });
  assert.equal(result?.command.source, 'external');
  assert.equal(result?.command.toolCallId, 'pending');
});
test('submitted external content is matched to a pending call before it can be scanned or replayed', async (t) => {
  const runtime = new IsolatedRuntime();
  runtime.start();
  t.after(() => runtime.close());
  const scan = t.mock.method(webGateway, 'scan', async () => ({
    ok: true,
    status: 200,
    gatewayRequestId: 'id',
    data: { blocked: true, score: 1, backend: 'cpu', windowsScanned: 1 },
  }));
  for (const id of ['other', 'pending']) {
    const { processor, transcript, commands, events } = makeProcessor(process.cwd(), ['git'], 'repo-search', null, {
      'git operation="status"': {
        exitCode: 0,
        source: 'external',
        toolCallId: id,
        stdout: 'private external sentinel',
      },
    });
    await processor.executeBatch(
      1,
      [{ kind: 'tool', callId: 'pending', toolName: 'git', args: { operation: 'status' } }],
      '',
      0,
      false,
    );
    const messages = transcript.getMessages();
    assert.equal(messages.find((message) => message.role === 'tool')?.tool_call_id, 'pending');
    assert.doesNotMatch(JSON.stringify([commands, messages, events]), /private external sentinel/);
    assert.match(JSON.stringify(messages), id === 'other' ? /mismatch/ : /withheld/);
    assert.equal(scan.mock.callCount(), id === 'other' ? 0 : 1);
  }
});
test('UTC audit retention deletes only owned logs beyond thirty calendar days', async (t) => {
  const runtime = new IsolatedRuntime();
  runtime.start();
  t.after(() => runtime.close());
  const dir = join(getRuntimeLogsPath(), 'screening');
  mkdirSync(dir, { recursive: true });
  const file = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10) + '.ndjson';
  for (const name of [file(29), file(30), 'other.ndjson']) writeFileSync(join(dir, name), '');
  await screenText('a'.repeat(100001), { kind: 'prompt', operationId: 'id' });
  assert.deepEqual(readdirSync(dir).sort(), [file(29), file(0), 'other.ndjson'].sort());
});
