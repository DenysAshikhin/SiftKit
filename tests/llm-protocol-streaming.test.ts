import { getActiveModelPreset } from '../src/config/getters.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HttpResponseError,
  type FullJsonResponse,
  type SseStreamOptions,
} from '../src/lib/http-client.ts';
import type { JsonObject } from '../src/lib/json-types.ts';
import type { SseFrame } from '../src/lib/sse-frame-parser.ts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import type { SiftConfig } from '../src/config/types.ts';
import { InferenceClient } from '../src/llm-protocol/inference-client.ts';
import type { LiveContentSnapshot } from '../src/llm-protocol/live-narration.ts';
import { CLEAN_STREAM_STOP } from '../src/llm-protocol/types.ts';
import { TEST_THROUGHPUT_AUDIT } from './_test-helpers.ts';

class StreamingHttpClient {
  readonly requests: SseStreamOptions[] = [];
  private readonly packets: JsonObject[];
  private readonly error: Error | null;

  constructor(packets: JsonObject[], error: Error | null = null) {
    this.packets = packets;
    this.error = error;
  }

  async requestJsonFull<T>(): Promise<FullJsonResponse<T>> {
    throw new Error('requestJsonFull should not be called by streaming tests');
  }

  async *streamSse(options: SseStreamOptions): AsyncGenerator<SseFrame> {
    this.requests.push(options);
    if (this.error) {
      throw this.error;
    }
    for (const packet of this.packets) {
      yield { event: 'message', data: JSON.stringify(packet) };
    }
    yield { event: 'message', data: '[DONE]' };
  }
}

function buildStreamingConfig(): SiftConfig {
  const config = getDefaultConfigObject();
  config.Server.ModelPresets.Presets[0].Model = 'local';
  Object.assign(getActiveModelPreset(config), {
    BaseUrl: 'http://127.0.0.1:8097',
    Reasoning: 'on',
  });
  const preset = config.Server.ModelPresets.Presets[0];
  if (!preset) {
    throw new Error('default config must include an inference preset');
  }
  preset.id = 'p1';
  preset.label = 'p1';
  preset.Model = 'local';
  preset.BaseUrl = 'http://127.0.0.1:8097';
  preset.Reasoning = 'on';
  preset.ReasoningContent = true;
  preset.PreserveThinking = true;
  config.Server.ModelPresets.ActivePresetId = 'p1';
  return config;
}

const streamingConfig = buildStreamingConfig();

for (const scenario of [
  { name: 'zero defaults', cached: 0, accepted: 0, rejected: 0, evaluated: 10 },
  { name: 'warm prompt and aggregated drafts', cached: 8, accepted: 12, rejected: 3, evaluated: 2 },
  { name: 'cached count exceeds prompt', cached: 12, accepted: 0, rejected: 4, evaluated: 0 },
]) {
  test(`upstream Tabby final streaming usage preserves ${scenario.name}`, async () => {
    const http = new StreamingHttpClient([
      { choices: [{ delta: { content: 'answer' } }] },
      { choices: [], usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: scenario.cached },
        completion_tokens_details: {
          accepted_prediction_tokens: scenario.accepted,
          rejected_prediction_tokens: scenario.rejected,
        },
      } },
    ]);
    const response = await new InferenceClient(http).chat({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: streamingConfig, model: 'local', messages: [{ role: 'user', content: 'hello' }],
      tools: [], maxTokens: 64, allowedToolNames: [],
    });
    assert.equal(response.usage.promptCacheTokens, scenario.cached);
    assert.equal(response.usage.promptEvalTokens, scenario.evaluated);
    assert.equal(response.usage.speculativeAcceptedTokens, scenario.accepted);
    assert.equal(response.usage.speculativeGeneratedTokens, scenario.accepted + scenario.rejected);
  });
}

test('inference streaming client assembles reasoning, content, timings, and native tool chunks', async () => {
  const thinkingUpdates: string[] = [];
  const contentUpdates: LiveContentSnapshot[] = [];
  const http = new StreamingHttpClient([
    {
      usage: {
        prompt_tokens: 10,
        completion_tokens: 4,
        completion_tokens_details: { reasoning_tokens: 1 },
        prompt_tokens_details: { cached_tokens: 3 },
      },
      timings: { prompt_n: 7, prompt_ms: 12, predicted_ms: 34 },
      choices: [{ delta: { reasoning_content: 'thinking ' } }],
    },
    { choices: [{ delta: { content: 'answer ' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool_1', function: { name: 'grep', arguments: '{"pattern":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'function', function: { name: 'grep', description: 'Search.', parameters: { type: 'object' } } }],
    maxTokens: 64,
    allowedToolNames: ['grep'],
    onThinkingDelta: (value) => thinkingUpdates.push(value),
    onContentDelta: (value) => contentUpdates.push(value),
  });

  const body = JSON.parse(http.requests[0]?.body || '{}');
  assert.equal(body.stream, true);
  assert.equal(body.timings_per_token, undefined);
  assert.equal(response.text, 'answer ');
  assert.equal(response.reasoningText, 'thinking ');
  assert.equal(response.toolCalls[0]?.function.arguments, '{"pattern":"x"}');
  assert.equal(response.usage.promptTokens, 10);
  assert.equal(response.usage.promptEvalTokens, 7);
  assert.equal(response.usage.promptCacheTokens, 3);
  assert.equal(response.usage.thinkingTokens, 1);
  assert.deepEqual(thinkingUpdates, ['thinking ']);
  assert.deepEqual(contentUpdates, [{
    rawText: 'answer ',
    narrationText: 'answer ',
  }]);
});

test('streaming client requests include_usage and captures a final usage-only chunk', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { reasoning_content: 'thinking ' } }] },
    { choices: [{ delta: { content: 'answer' } }] },
    {
      choices: [],
      usage: {
        prompt_tokens: 22232,
        completion_tokens: 40,
        total_tokens: 22272,
        prompt_tokens_details: { cached_tokens: 21421 },
      },
    },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  const body = JSON.parse(http.requests[0]?.body || '{}');
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(response.usage.promptTokens, 22232);
  assert.equal(response.usage.completionTokens, 40);
  assert.equal(response.usage.totalTokens, 22272);
  assert.equal(response.usage.promptCacheTokens, 21421);
  assert.equal(response.usage.promptEvalTokens, 811);
});

test('inference streaming client does not reinterpret JSON in reasoning as an action', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { reasoning: 'prefix {"action":"finish","output":"done"} suffix' } }] },
    { choices: [{ delta: { content: 'final answer' } }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  assert.equal(response.text, 'final answer');
  assert.equal(response.reasoningText, 'prefix {"action":"finish","output":"done"} suffix');
  assert.deepEqual(response.stop, CLEAN_STREAM_STOP);
});

test('inference streaming client reads no tool call from valid tool-call markup in content', async () => {
  const markup = 'Visible prefix <tool_call><function=git><parameter=operation>status</parameter></function></tool_call>';
  const http = new StreamingHttpClient([
    { choices: [{ delta: { content: markup } }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  assert.equal(response.text, markup);
  assert.equal(response.narrationText, markup);
  assert.equal(response.rawText, markup);
  assert.deepEqual(response.toolCalls, []);
});

test('inference streaming client converts transient HTTP stream errors', async () => {
  const http = new StreamingHttpClient([], new HttpResponseError(503, 'loading model'));

  await assert.rejects(
    () => new InferenceClient(http).chat({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: streamingConfig,
      model: 'local',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      maxTokens: 64,
      // Conversion is under test, not the retry loop; without this the client
      // spends the full 30 s retry window replaying the always-503 fake.
      retry: false,
      allowedToolNames: [],
    }),
    /HTTP 503: loading model/u,
  );
});

test('inference streaming client covers empty packets, thinking fallback, and malformed tool chunks', async () => {
  const repeatedArgTags = `prefix ${'</arg_value>'.repeat(48)}`;
  const http = new StreamingHttpClient([
    {},
    { choices: [] },
    { choices: [{ delta: { thinking: 'deep ' } }] },
    {
      choices: [{
        delta: {
          content: repeatedArgTags,
          tool_calls: [
            null,
            {},
            { index: 2, id: 123, function: 'bad' },
            { index: 3, id: 'bad', function: { name: 'not_allowed', arguments: '{}' } },
          ],
        },
      }],
    },
    { choices: [{ delta: { content: ' trailing content' } }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  // The malformed tool_calls chunk in the content frame sets a native tool
  // boundary, so `text` is visible text up to that point; `rawText` keeps the
  // full stream, proving the trailing frame was read and nothing was truncated.
  assert.equal(response.text, repeatedArgTags);
  assert.equal(response.rawText, `${repeatedArgTags} trailing content`);
  assert.equal(response.reasoningText, 'deep ');
  // Chunks without a name stay calls, so the planner rejects them instead of their vanishing.
  assert.deepEqual(response.toolCalls.map((call) => [call.id, call.function.name]), [['call_0', ''], ['call_2', ''], ['bad', 'not_allowed']]);
  assert.deepEqual(response.stop, CLEAN_STREAM_STOP);
});

test('inference streaming client rejects an empty stream as degenerate', async () => {
  await assert.rejects(
    () => new InferenceClient(new StreamingHttpClient([])).chat({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: streamingConfig,
      model: 'local',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      maxTokens: 64,
      allowedToolNames: [],
    }),
    /stream produced no frames/u,
  );
});

test('inference streaming client wraps non-error stream failures', async () => {
  class StringThrowingStreamingClient extends StreamingHttpClient {
    override async *streamSse(): AsyncGenerator<SseFrame> {
      throw 'stream failed';
    }
  }

  await assert.rejects(
    () => new InferenceClient(new StringThrowingStreamingClient([])).chat({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: streamingConfig,
      model: 'local',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      maxTokens: 64,
      allowedToolNames: [],
    }),
    /stream failed/u,
  );
});

test('inference streaming client captures the backend eos_reason from the final frame', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { content: 'answer' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop', eos_reason: 'loop_detected' }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  assert.equal(response.stop.backendEosReason, 'loop_detected');
});

test('inference streaming client omits backendEosReason when no frame carries eos_reason', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { content: 'answer' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  assert.equal(response.stop.backendEosReason, null);
});

test('inference streaming client captures a max-token finish_reason from the final frame', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { content: 'answer' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
  ]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  assert.deepEqual(response.stop, { backendEosReason: null, finishReason: 'length' });
});

// Activity is observed on every validated provider frame, with no live-text subscriber at all:
// a headless run renews ownership from the frames themselves, never from delivered text.
test('inference streaming client reports each valid frame to the activity observer', async () => {
  const http = new StreamingHttpClient([
    { choices: [{ delta: { reasoning_content: 'thinking ' } }] },
    { choices: [{ delta: { content: 'answer ' } }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);
  const observer = { activity: 0, recordActivity() { this.activity += 1; } };

  await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
    activityObserver: observer,
  });

  assert.equal(observer.activity, 3);
});

test('inference streaming client does not report invalid or error frames as activity', async () => {
  class InvalidFrameClient extends StreamingHttpClient {
    override async *streamSse(): AsyncGenerator<SseFrame> {
      yield { event: 'message', data: 'not json' };
      yield { event: 'message', data: JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) };
      yield { event: 'message', data: JSON.stringify({ error: { message: 'boom', code: 500 } }) };
    }
  }
  const observer = { activity: 0, recordActivity() { this.activity += 1; } };

  await assert.rejects(() => new InferenceClient(new InvalidFrameClient([])).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: streamingConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
    retry: false,
    activityObserver: observer,
  }));

  assert.equal(observer.activity, 1);
});
