import { before, after } from 'node:test';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResearchTools } from '../src/web-search/research-tools.ts';
import { gatewayFixture, source } from './helpers/web-gateway.ts';

const runtime = new IsolatedRuntime();
before(() => runtime.start());
after(() => runtime.close());
const audit = { operationId: 'test', toolCallId: 'outer', innerCallId: 'inner' };

test('short labels index only screened results, never expose UUIDs or carry authority across requests', async (t) => {
  const { client, paths, replies } = await gatewayFixture(t);
  const tools = new ResearchTools(client);
  const notice = 'Some results were withheld by prompt-injection screening.';
  replies.push(
    { status: 200, body: { results: [source(1), source(2)], withheld: 1, notice } },
    { status: 200, body: { results: [source(2), source(3)], withheld: 0 } },
  );
  const first = await tools.execute('web_search', '{"query":"first"}', audit);
  assert.match(first.content, /S1.*S2.*withheld.*prompt-injection/);
  assert.doesNotMatch(first.content, /00000000/);
  const second = await tools.execute('web_search', '{"query":"second"}', audit);
  assert.match(second.content, /S2.*S3/);
  for (const sourceId of ['S4', 'S01', 's1', source(1).url, source(1).sourceId]) {
    await tools.execute('web_open', JSON.stringify({ sourceId }), audit);
  }
  await new ResearchTools(client).execute('web_open', '{"sourceId":"S1"}', audit);
  assert.equal(paths.length, 2);
  const page = { url: 'https://example.org/final', text: 'Exact screened text' };
  replies.push({ status: 200, body: page }, { status: 404, body: { error: 'expired' } });
  assert.equal((await tools.execute('web_open', '{"sourceId":"S3"}', audit)).content, JSON.stringify(page));
  assert.equal(paths[2], '/page?source=' + source(3).sourceId);
  assert.deepEqual(tools.select(['S3', 'S3']), { pages: [page] });
  assert.equal(tools.select(['S1']), null);
  assert.match((await tools.execute('web_open', '{"sourceId":"S1"}', audit)).content, /expired/);
  await tools.execute('web_open', '{"sourceId":"S1"}', audit);
  assert.equal(paths.length, 4);
});

test('invalid metadata cannot grant authority and invalid pages cannot be selected', async (t) => {
  const { client, paths, replies } = await gatewayFixture(t);
  const tools = new ResearchTools(client);
  replies.push({ status: 200, body: { results: [source(1), { ...source(2), title: 'x'.repeat(501) }], withheld: 0 } });
  await tools.execute('web_search', '{"query":"bad"}', audit);
  await tools.execute('web_open', '{"sourceId":"S1"}', audit);
  assert.equal(paths.length, 1);
  replies.push({ status: 200, body: { results: [source(1)], withheld: 0 } });
  await tools.execute('web_search', '{"query":"ok"}', audit);
  for (const reply of [
    { status: 422, body: { error: 'Page withheld: too long to screen.' } },
    { status: 200, body: { url: 'https://example.org', text: 'x'.repeat(12001) } },
    { status: 503, body: { error: 'sensitive' } },
  ]) {
    replies.push(reply);
    const result = await tools.execute('web_open', '{"sourceId":"S1"}', audit);
    assert.doesNotMatch(result.content, /sensitive|xxx/);
    assert.equal(tools.select(['S1']), null);
  }
});
