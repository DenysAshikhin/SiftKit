import { before, after } from 'node:test';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';
import { getRuntimeLogsPath } from '../src/config/paths.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { TEST_THROUGHPUT_AUDIT } from './_test-helpers.ts';
import { startFakeChatServer } from './helpers/fake-chat-server.ts';
import { mockSiftConfig } from './helpers/mock-config.ts';
import { gatewayFixture, source } from './helpers/web-gateway.ts';
import { fallback } from '../src/web-search/web-reply.ts';
import { ResearchLoop } from '../src/web-search/research-loop.ts';
import type { JsonObject } from '../src/lib/json-types.ts';

const runtime = new IsolatedRuntime();
before(() => runtime.start());
after(() => runtime.close());

function call(index: number, name: string, args: JsonObject) {
  return { index, id: 'tool-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
async function fixture(t: TestContext, replies: JsonObject[]) {
  const gateway = await gatewayFixture(t);
  const model = await startFakeChatServer({ content: 'unexpected', replies });
  t.after(model.close);
  const config = mockSiftConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: model.baseUrl }] } } });
  const loop = new ResearchLoop(
    {
      config,
      model: 'mock-model',
      baseUrl: model.baseUrl,
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      thinking: { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false },
      totalContextTokens: 8192,
    },
    gateway.client,
  );
  return { gateway, model, loop };
}

test('isolated provider sees labels only and returns actual opened content, with no selection prose', async (t) => {
  const { gateway, model, loop } = await fixture(t, [
    { tool_calls: [call(0, 'web_search', { query: 'public' })] },
    { tool_calls: [call(1, 'web_open', { sourceId: 'S4' }), call(2, 'web_open', { sourceId: 'S1' })] },
    { content: '{"sourceIds":["S1"]}' },
  ]);
  const page = { url: 'https://example.org/final', text: 'Verified evidence' };
  gateway.replies.push({ status: 200, body: { results: [source(1)], withheld: 0 } }, { status: 200, body: page });
  assert.equal(await loop.run('public', 'outer'), JSON.stringify({ pages: [page] }));
  assert.deepEqual(gateway.paths, ['/search?q=public', '/page?source=' + source(1).sourceId]);
  const body = model.bodyAt(2);
  assert.equal(body.model, 'mock-model');
  assert.doesNotMatch(JSON.stringify(body), /00000000|web_fetch|resultSource|outer/);
  assert.match(JSON.stringify(body.messages), /tool-1.*tool-2.*Unknown source.*Verified evidence/);
  assert.equal(model.requestCount(), 3);
  const dir = join(getRuntimeLogsPath(), 'screening');
  const audit = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
  assert.match(audit, /"gatewayRequestId":"request-2"/);
  assert.match(audit, /"innerCallId":"tool-2"/);
  assert.match(audit, /"toolCallId":"outer"/);
  assert.doesNotMatch(audit, /Verified evidence|lead only/);
});

for (const limit of [429, 25])
  test('closes the batch and forces a single private selection on ' + limit, async (t) => {
    const { gateway, model, loop } = await fixture(t, [
      { tool_calls: Array.from({ length: 27 }, (_, i) => call(i, 'web_search', { query: 'q' + i })) },
      { content: '<tool_call name="web_open">' },
    ]);
    for (let i = 0; i < 27; i++)
      gateway.replies.push(
        limit === 429 ? { status: 429, body: { error: 'limit' } } : { status: 200, body: { results: [], withheld: 0 } },
      );
    assert.equal(await loop.run('q', 'outer'), fallback);
    assert.equal(gateway.paths.length, limit === 429 ? 1 : 25);
    assert.equal(model.bodyAt(1).tool_choice, 'none');
    const messages = JSON.stringify(model.bodyAt(1).messages);
    assert.deepEqual(
      Array.from(messages.matchAll(/"tool_call_id":"([^"]+)"/gu), (match) => match[1]),
      Array.from({ length: 27 }, (_, i) => 'tool-' + i),
    );
    assert.equal(messages.match(/Web research limit reached/gu)?.length, limit === 429 ? 26 : 2);
    await loop.run('q', 'again');
    assert.equal(model.requestCount(), 2);
  });

test('duplicate call ids fail before execution', async (t) => {
  const c = call(0, 'web_search', { query: 'bad' });
  const { gateway, loop } = await fixture(t, [{ tool_calls: [c, { ...c, index: 1 }] }]);
  assert.equal(await loop.run('q', 'outer'), fallback);
  assert.deepEqual(gateway.paths, []);
});
test('twenty-five calls are shared by research requests and reset only for a new turn', async (t) => {
  const searchBatch = { tool_calls: Array.from({ length: 13 }, (_, i) => call(i, 'web_search', { query: 'q' + i })) };
  const done = { content: '{"sourceIds":[]}' };
  const { gateway, model, loop } = await fixture(t, [searchBatch, done, searchBatch, done, searchBatch, done]);
  for (let i = 0; i < 38; i++) gateway.replies.push({ status: 200, body: { results: [], withheld: 0 } });
  await loop.run('one', 'first');
  assert.equal(gateway.paths.length, 13);
  assert.equal(model.bodyAt(1).tool_choice, 'auto');
  await loop.run('two', 'second');
  await loop.run('three', 'third');
  assert.equal(gateway.paths.length, 25);
  assert.equal(model.requestCount(), 4);
  assert.equal(model.bodyAt(3).tool_choice, 'none');
  loop.resetTurn();
  await loop.run('four', 'fourth');
  assert.equal(gateway.paths.length, 38);
  assert.equal(model.bodyAt(4).tool_choice, 'auto');
  assert.doesNotMatch(JSON.stringify(model.bodyAt(4)), /No more tools/);
});

test('a malformed gateway success never records a passing verdict', async (t) => {
  const { gateway, loop } = await fixture(t, [
    { tool_calls: [call(0, 'web_search', { query: 'oversized' })] },
    { content: '{"sourceIds":["S1"]}' },
  ]);
  gateway.replies.push({ status: 200, body: { results: [{ ...source(1), snippet: 'X'.repeat(2001) }], withheld: 0 } });
  assert.equal(await loop.run('invalid', 'oversized-call'), fallback);
  const dir = join(getRuntimeLogsPath(), 'screening');
  const audit = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
  const entry = audit.split('\n').find((line) => line.includes('oversized-call'));
  assert.match(entry ?? '', /"verdict":"failed"/);
  assert.doesNotMatch(entry ?? '', /XXXX/);
});
test('missing tool id cannot dispatch a gateway request', async (t) => {
  const { gateway, loop } = await fixture(t, [
    { tool_calls: [{ index: 0, type: 'function', function: { name: 'web_search', arguments: '{"query":"test"}' } }] },
  ]);
  assert.equal(await loop.run('q', 'outer'), fallback);
  assert.deepEqual(gateway.paths, []);
});
