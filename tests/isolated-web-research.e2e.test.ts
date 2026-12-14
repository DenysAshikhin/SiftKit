import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTaskLoop } from '../src/repo-search/engine.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { webGateway } from '../src/web-search/gateway-client.ts';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';
import { createEmptyPresetSystemContext } from './helpers/empty-preset-system-context.ts';
import { startFakeChatServer } from './helpers/fake-chat-server.ts';
import { mockSiftConfig } from './helpers/mock-config.ts';
import { gatewayFixture, source } from './helpers/web-gateway.ts';

function call(index: number, id: string, name: string, args: Record<string, string>) {
  return { index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

for (const status of [200, 422, 503])
  test('same model, separate context and screened page status ' + status, async (t) => {
    const runtime = new IsolatedRuntime();
    runtime.start();
    t.after(() => runtime.close());
    const fake = await gatewayFixture(t);
    const scan = t.mock.method(webGateway, 'scan', async () => { throw new Error('Unexpected second scan'); });
    t.mock.method(webGateway, 'search', fake.client.search.bind(fake.client));
    t.mock.method(webGateway, 'page', fake.client.page.bind(fake.client));
    const page = { url: 'https://example.org/final', text: 'verified page body' };
    fake.replies.push(
      {
        status: 200,
        body: {
          results: [source(1)],
          withheld: 1,
          notice: 'Some results were withheld by prompt-injection screening.',
        },
      },
      {
        status,
        body:
          status === 200
            ? page
            : {
                error:
                  status === 422
                    ? 'Page withheld: prompt-injection screening flagged it.'
                    : 'Screening is unavailable, so nothing was returned.',
              },
      },
    );
    const answer = status === 200 ? 'Verified [source](https://example.org/final)' : 'Could not verify.';
    const model = await startFakeChatServer({
      content: 'unexpected',
      replies: [
        { tool_calls: [call(0, 'parent', 'web_search', { query: 'public topic' })] },
        { tool_calls: [call(0, 'inner-search', 'web_search', { query: 'inner-query-sentinel' })] },
        {
          tool_calls: [
            call(0, 'inner-bad', 'web_open', { sourceId: 'S2' }),
            call(1, 'inner-ok', 'web_open', { sourceId: 'S1' }),
          ],
        },
        { content: status === 200 ? '{"sourceIds":["S1"]}' : '{"sourceIds":[]}' },
        { content: answer },
      ],
    });
    t.after(model.close);
    const result = await runTaskLoop(
      { id: 'chat', question: 'parent-private' },
      {
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        repoRoot: process.cwd(),
        systemContext: createEmptyPresetSystemContext(),
        baseUrl: model.baseUrl,
        model: 'mock-model',
        config: mockSiftConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: model.baseUrl, NumCtx: 32000 }] } } }),
        runtimeProfile: new RepoSearchRuntimeProfile('chat'),
        maxTurns: 4,
        plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['web_search']),
      },
    );
    assert.equal(result.finalOutput, answer);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(model.requestCount(), 5);
    assert.deepEqual(fake.paths, ['/search?q=inner-query-sentinel', '/page?source=' + source(1).sourceId]);
    for (const i of [1, 2, 3]) {
      assert.equal(model.bodyAt(i).model, model.bodyAt(0).model);
      assert.doesNotMatch(JSON.stringify(model.bodyAt(i)), /parent-private|00000000/);
    }
    const continuation = JSON.stringify(model.bodyAt(4));
    assert.match(continuation, /parent-private.*"tool_call_id":"parent"|"tool_call_id":"parent".*parent-private/);
    assert.doesNotMatch(continuation, /inner-|lead only|sourceIds|inner-query-sentinel|withheld|web_open/);
    if (status === 200) assert.ok(continuation.includes(JSON.stringify(JSON.stringify({ pages: [page] }))));
    else assert.doesNotMatch(continuation, /verified page body/);
  });
