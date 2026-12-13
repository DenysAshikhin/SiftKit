import { emptyInferenceThroughput } from '../src/lib/inference-throughput.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import type {
  InferenceChatMessage,
  InferenceChatRequest,
  InferenceToolDefinition,
  NormalizedInferenceChatResponse,
} from '../src/llm-protocol/types.ts';
import { CLEAN_STREAM_STOP, INFERENCE_PROTOCOL_FORMAT } from '../src/llm-protocol/types.ts';
import { buildReplayToolCall, containsToolCallMarkup } from '../src/llm-protocol/tool-call-parser.ts';
import { formatToolCommand } from '../src/repo-search/engine/tool-command.ts';
import { InferenceClient } from '../src/llm-protocol/inference-client.ts';
import { HttpResponseError, type FullJsonResponse, type RequestJsonOptions, type SseStreamOptions } from '../src/lib/http-client.ts';
import type { JsonValue } from '../src/lib/json-types.ts';
import type { SseFrame } from '../src/lib/sse-frame-parser.ts';
import type { SiftConfig } from '../src/config/types.ts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { getActiveModelPreset } from '../src/config/index.ts';
import { TEST_THROUGHPUT_AUDIT } from './_test-helpers.ts';

test('llm protocol types model text, reasoning, and tool-call responses', () => {
  assert.equal(INFERENCE_PROTOCOL_FORMAT, 'openai-compatible');

  const message: InferenceChatMessage = {
    role: 'assistant',
    content: 'answer',
    reasoning_content: 'thinking',
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'grep', arguments: '{"pattern":"x"}' },
    }],
  };
  const tool: InferenceToolDefinition = {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search repository text.',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
    },
  };
  const request: InferenceChatRequest = {
    model: 'local',
    messages: [{ role: 'user', content: 'find x' }],
    tools: [tool],
    parallel_tool_calls: true,
    stream: true,
    chat_template_kwargs: {
      enable_thinking: true,
    },
  };
  const response: NormalizedInferenceChatResponse = {
    text: 'answer',
    rawText: 'answer',
    narrationText: 'answer',
    reasoningText: 'thinking',
    toolCalls: message.tool_calls || [],
    usage: {
    throughput: emptyInferenceThroughput(),
      promptTokens: 3,
      completionTokens: 4,
      totalTokens: 7,
      outputTokens: 4,
      thinkingTokens: 1,
      promptCacheTokens: null,
      promptEvalTokens: 3,
    },
    raw: { choices: [{ message }] },
    stop: CLEAN_STREAM_STOP,
  };

  assert.equal(request.chat_template_kwargs?.reasoning_content, undefined);
  assert.equal(response.toolCalls[0]?.function.name, 'grep');
});

test('replay preserves a path array and never accepts a partial path list', () => {
  const path = ['src/a b.ts', 'examples/x]y.ts', 'docs/a"quoted".ts', 'src\\folder', 'x,stat=true'];
  const command = formatToolCommand('git', [['operation', 'diff'], ['path', path], ['stat', true]]);
  const replay = buildReplayToolCall({ id: 'scoped', command });
  assert.equal(replay.function.arguments, JSON.stringify({ operation: 'diff', path, stat: true }));
  assert.throws(() => buildReplayToolCall({ id: 'bad', command: 'git operation="diff" path=["a" stat=true' }),
    /Cannot replay/u);
});

test('replay tool-call helper emits real tool protocol names and rejects unknown commands', () => {
  const searchCall = buildReplayToolCall({ id: 'call_search', command: 'web_search query="local inference"' });
  const fetchCall = buildReplayToolCall({ id: 'call_fetch', command: 'web_fetch url="https://example.test/page"' });
  const grepCall = buildReplayToolCall({ id: 'call_grep', command: 'grep pattern="name" path="package.json" limit=20' });
  const gitCall = buildReplayToolCall({ id: 'call_git', command: 'git operation="status"' });
  const writeCall = buildReplayToolCall({ id: 'call_write', command: 'write path="note.txt" bytes=8 sha="abcd1234"' });
  const editCall = buildReplayToolCall({ id: 'call_edit', command: 'edit path="note.txt" edits=2 sha="efgh5678"' });
  const runCall = buildReplayToolCall({ id: 'call_run', command: 'run command="npm test" cwd="dashboard" timeoutMs=30000' });

  assert.equal(searchCall.function.name, 'web_search');
  assert.equal(searchCall.function.arguments, '{"query":"local inference"}');
  assert.equal(fetchCall.function.name, 'web_fetch');
  assert.equal(fetchCall.function.arguments, '{"url":"https://example.test/page"}');
  assert.equal(grepCall.function.name, 'grep');
  assert.equal(grepCall.function.arguments, '{"pattern":"name","path":"package.json","limit":20}');
  assert.equal(gitCall.function.name, 'git');
  assert.equal(gitCall.function.arguments, '{"operation":"status"}');
  assert.equal(writeCall.function.name, 'write');
  assert.equal(writeCall.function.arguments, '{"path":"note.txt","bytes":8,"sha":"abcd1234"}');
  assert.equal(editCall.function.name, 'edit');
  assert.equal(editCall.function.arguments, '{"path":"note.txt","edits":2,"sha":"efgh5678"}');
  assert.equal(runCall.function.name, 'run');
  assert.equal(runCall.function.arguments, '{"command":"npm test","cwd":"dashboard","timeoutMs":30000}');
  assert.throws(
    () => buildReplayToolCall({ id: 'call_unknown', command: 'not-a-tool: x' }),
    /Cannot replay unknown persisted tool command/u,
  );
});

type CapturedRequest = { url: string; body?: string; headers?: Record<string, string> };

class CapturingHttpClient {
  readonly requests: CapturedRequest[] = [];
  private readonly responses: Array<FullJsonResponse<JsonValue> | Error>;
  private readonly frameSets: Array<string[] | Error>;

  constructor(responses: Array<FullJsonResponse<JsonValue> | Error> = [], frameSets: Array<string[] | Error> = []) {
    this.responses = responses;
    this.frameSets = frameSets;
  }

  async requestJsonFull<T>(options: RequestJsonOptions, schema: z.ZodType<T>): Promise<FullJsonResponse<T>> {
    if (options.url.includes('/v1/chat/completions')) {
      throw new Error('chat must not use requestJsonFull');
    }
    this.requests.push({
      url: options.url,
      ...(typeof options.body === 'string' ? { body: options.body } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
    });
    const response = this.responses.shift();
    if (!response) {
      throw new Error(`no queued response for ${options.url}`);
    }
    if (response instanceof Error) {
      throw response;
    }
    return { statusCode: response.statusCode, rawText: response.rawText, body: schema.parse(response.body) };
  }

  async *streamSse(options: SseStreamOptions): AsyncGenerator<SseFrame> {
    this.requests.push({ url: options.url, body: options.body });
    const frames = this.frameSets.shift() ?? [JSON.stringify({
      choices: [{ delta: { content: 'ok', reasoning_content: 'think' } }],
      usage: {
    throughput: emptyInferenceThroughput(), prompt_tokens: 3, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } },
    })];
    if (frames instanceof Error) {
      throw frames;
    }
    for (const data of frames) {
      yield { event: 'message', data };
    }
    yield { event: 'message', data: '[DONE]' };
  }
}

class StringThrowingHttpClient extends CapturingHttpClient {
  override async requestJsonFull<T>(): Promise<FullJsonResponse<T>> {
    throw 'string failure';
  }
}

function jsonResponse(body: JsonValue, statusCode = 200, rawText = JSON.stringify(body)): FullJsonResponse<JsonValue> {
  return {
    statusCode,
    rawText,
    body,
  };
}

function buildProtocolConfig(preserveThinking = false): SiftConfig {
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
  preset.PreserveThinking = preserveThinking;
  config.Server.ModelPresets.ActivePresetId = 'p1';
  return config;
}

const protocolConfig = buildProtocolConfig();
const protocolTarget = { baseUrl: 'http://127.0.0.1:8097' };

test('client builds chat request with thinking kwargs and tools', async () => {
  const http = new CapturingHttpClient();
  const client = new InferenceClient(http);
  await client.chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: protocolConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{
      type: 'function',
      function: {
        name: 'grep',
        description: 'Search.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    }],
    maxTokens: 64,
    allowedToolNames: ['grep'],
  });

  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.equal(http.requests[0]?.url, 'http://127.0.0.1:8097/v1/chat/completions');
  assert.deepEqual(body.chat_template_kwargs, {
    enable_thinking: true,
    reasoning_effort: 'xhigh',
  });
  assert.equal(body.parallel_tool_calls, true);
  assert.equal(body.tools[0].function.name, 'grep');
});

test('inference client counts tokens only from a TabbyAPI encode response, plus model fallbacks and status errors', async () => {
  const countClient = new InferenceClient(new CapturingHttpClient([
    jsonResponse({ tokens: [4, 5, 6], length: 3 }),
    jsonResponse({ count: 7 }),
  ]));

  assert.equal((await countClient.encodeTokens(protocolTarget, { text: 'a' })).length, 3);
  // Only TabbyAPI is a backend; any other response shape fails loudly instead of counting as 0.
  await assert.rejects(() => countClient.encodeTokens(protocolTarget, { text: 'b' }, { retryMaxWaitMs: 0 }));

  const modelClient = new InferenceClient(new CapturingHttpClient([
    jsonResponse({ data: [{ id: '' }, { model: 'fallback-model' }] }),
    jsonResponse({ models: ['plain-model'] }),
    jsonResponse({ error: 'bad' }, 500, 'server exploded'),
  ]));

  assert.deepEqual(await modelClient.listModels(protocolConfig), ['fallback-model']);
  assert.deepEqual(await modelClient.listModels(protocolConfig), ['plain-model']);
  await assert.rejects(() => modelClient.listModels(protocolConfig), /HTTP 500: server exploded/u);

  const status = await new InferenceClient(new CapturingHttpClient([
    jsonResponse({ error: 'bad' }, 500, 'server exploded'),
  ])).getStatus(protocolConfig);
  assert.deepEqual(status, { ok: false, models: [], error: 'HTTP 500: server exploded (code=model_list_failed)' });
});

test('inference client accepts current object-valued model lists', async () => {
  const client = new InferenceClient(new CapturingHttpClient([
    jsonResponse({
      models: [{
        name: 'Qwen3.6-27B-EXL3',
        model: 'Qwen3.6-27B-EXL3',
      }],
      data: [{ id: 'Qwen3.6-27B-EXL3' }],
    }),
    jsonResponse({
      models: [{ name: 'fallback-name-exl3' }],
    }),
  ]));

  const current = await client.probeModelsAtBaseUrl('http://127.0.0.1:8097');
  assert.equal(current.statusCode, 200);
  assert.deepEqual(current.models, ['Qwen3.6-27B-EXL3']);

  const fallback = await client.probeModelsAtBaseUrl('http://127.0.0.1:8097');
  assert.deepEqual(fallback.models, ['fallback-name-exl3']);
});

test('inference client covers streamed request and response normalization branches', async () => {
  const http = new CapturingHttpClient([], [[
    JSON.stringify({
      choices: [{ delta: { content: 'fallback text', reasoning_content: 'reason trace' } }],
      usage: {
    throughput: emptyInferenceThroughput(),
        prompt_tokens: 11,
        completion_tokens: 13,
        total_tokens: 24,
        output_tokens_details: { thinking_tokens: 3 },
        input_tokens_details: { cached_tokens: 4 },
      },
    }),
    JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_finish', function: { name: 'finish', arguments: '{"output":"done"}' } }] } }],
    }),
  ]]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: protocolConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 33,
    responseFormat: { type: 'json_object' },
    reasoningOverride: 'off',
    retry: false,
    allowedToolNames: ['finish'],
  });

  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.equal(body.cache_prompt, undefined);
  assert.equal(body.id_slot, undefined);
  assert.equal(body.temperature, getActiveModelPreset(protocolConfig).Temperature);
  assert.equal(body.tools, undefined);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.custom_value, undefined);
  assert.equal(response.text, 'fallback text');
  assert.equal(response.reasoningText, 'reason trace');
  assert.equal(response.toolCalls[0]?.function.name, 'finish');
  assert.equal(response.usage.promptEvalTokens, 7);
  assert.equal(response.usage.thinkingTokens, 3);
});

test('EXL3 token encoding targets an explicit engine with its authorization and a templated body', async () => {
  const http = new CapturingHttpClient([jsonResponse({ tokens: [1, 2], length: 2 })]);
  const body = { text: [{ role: 'user', content: 'hi' }], chat_template_kwargs: { enable_thinking: false } };

  const response = await new InferenceClient(http).encodeTokens(
    { baseUrl: 'http://127.0.0.1:9000/', authorization: 'Bearer key' },
    body,
  );

  assert.equal(response.length, 2);
  assert.equal(http.requests[0]?.url, 'http://127.0.0.1:9000/v1/token/encode');
  assert.deepEqual(http.requests[0]?.headers, { authorization: 'Bearer key' });
  assert.deepEqual(JSON.parse(String(http.requests[0]?.body)), body);
});

test('EXL3 forwards native tools and response format and reads native tool calls', async () => {
  const config = buildProtocolConfig();
  config.Server.ModelPresets.Presets[0].Backend = 'exl3';
  config.Server.ModelPresets.Presets[0].BaseUrl = 'http://127.0.0.1:8098';
  const http = new CapturingHttpClient([], [[
    JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_grep', function: { name: 'grep', arguments: '{"pattern":"SelectedBackend"}' } }] } }],
    }),
  ]]);
  const tool: InferenceToolDefinition = {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search repository text.',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
    },
  };

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config,
    model: '3.6_27B',
    messages: [{ role: 'user', content: 'find it' }],
    tools: [tool],
    maxTokens: 32,
    responseFormat: { type: 'json_object' },
    allowedToolNames: ['grep'],
  });

  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.deepEqual(body.tools, [tool]);
  assert.equal(body.parallel_tool_calls, true);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(response.toolCalls[0]?.function.name, 'grep');
  assert.equal(response.text, '');
  const toolCallArguments = response.toolCalls[0]?.function.arguments;
  assert.ok(typeof toolCallArguments === 'string');
  assert.deepEqual(JSON.parse(toolCallArguments), { pattern: 'SelectedBackend' });
});

test('OpenAI response normalization accepts Tabby nullable optional fields', async () => {
  const config = buildProtocolConfig();
  config.Server.ModelPresets.Presets[0].Backend = 'exl3';
  config.Server.ModelPresets.Presets[0].BaseUrl = 'http://127.0.0.1:8098';
  const http = new CapturingHttpClient([], [[
    JSON.stringify({ choices: [{ delta: { content: 'EXL3 response' } }] }),
  ]]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config,
    baseUrl: 'http://127.0.0.1:8098',
    model: '3.6_27B',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 16,
    allowedToolNames: [],
  });

  assert.equal(response.text, 'EXL3 response');
  assert.equal(response.reasoningText, '');
  assert.deepEqual(response.toolCalls, []);
  assert.equal(response.usage.promptTokens, null);
});

test('replay tool-call helper keeps quoted and escaped values and rejects unparseable arguments', () => {
  const quotedSearch = buildReplayToolCall({ id: 'quoted', command: 'web_search query="local inference"' });
  const escapedRead = buildReplayToolCall({ id: 'escaped', command: 'read path="src/a b.ts" offset=1 limit=40' });
  assert.equal(quotedSearch.function.arguments, '{"query":"local inference"}');
  assert.equal(escapedRead.function.arguments, '{"path":"src/a b.ts","offset":1,"limit":40}');
  // A native tool call with no parseable arguments is not replayable.
  assert.throws(
    () => buildReplayToolCall({ id: 'spaces', command: 'web_search query=   ' }),
    /Cannot replay unknown persisted tool command/u,
  );
  assert.throws(
    () => buildReplayToolCall({ id: 'bare', command: 'web_fetch' }),
    /Cannot replay unknown persisted tool command/u,
  );
  assert.throws(
    () => buildReplayToolCall({ id: 'unknown', command: 'cat src/a.ts' }),
    /Cannot replay unknown persisted tool command/u,
  );
  assert.throws(
    () => buildReplayToolCall({ id: 'empty', command: '' }),
    /Cannot replay unknown persisted tool command/u,
  );
});

const PROVIDER_ABORT = 'Chat completion aborted. Please check the server console.';
const TRACE = [
  'Traceback (most recent call last):',
  '  File "C:/private-user/backend/draft_confidence.py", line 103, in score',
  '    score(prompt="secret-prompt")',
  'OverflowError: math range error',
].join('\n');

test('concurrent stream and HTTP failures carry only the matching diagnostic and never retry a trace', async () => {
  const traced = { error: { message: PROVIDER_ABORT, trace: TRACE } };
  const second = { error: { message: PROVIDER_ABORT, trace: TRACE.replace('OverflowError: math range error', 'NewBackendError: ECONNRESET in generator') } };
  const http = new CapturingHttpClient([], [[JSON.stringify(traced)], [JSON.stringify(second)], new HttpResponseError(500, JSON.stringify(traced)),
    [JSON.stringify({ error: { message: PROVIDER_ABORT, trace: null } })]]);
  const client = new InferenceClient(http);
  const results = await Promise.allSettled(['first', 'second', 'third', 'fourth'].map((requestId) => client.chat({
    throughputAudit: { ...TEST_THROUGHPUT_AUDIT, requestId }, config: protocolConfig, model: 'local',
    messages: [{ role: 'user', content: 'secret-prompt' }], tools: [], maxTokens: 16, allowedToolNames: [],
  })));
  assert.equal(http.requests.length, 4);
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 'rejected');
    assert.ok(result.reason instanceof Error);
    const message = result.reason.message;
    assert.match(message, new RegExp('request_id=' + ['first', 'second', 'third', 'fourth'][index], 'u'));
    assert.doesNotMatch(message, /private-user|secret-prompt|Traceback|exited unexpectedly/u);
    if (index === 3) {
      assert.match(message, /generation_failed/u);
      assert.doesNotMatch(message, /OverflowError|NewBackendError|draft_confidence/u);
    } else {
      assert.match(message, /draft_confidence\.py:103/u);
      assert.match(message, index === 1 ? /NewBackendError/u : /OverflowError/u);
      assert.doesNotMatch(message, index === 1 ? /OverflowError/u : /NewBackendError/u);
    }
  }
});

test('token and model endpoints preserve safe causes without echoing the response', async () => {
  const body = { error: { code: 'template_error', message: 'Unsupported image input', trace: TRACE }, prompt: 'secret-prompt' };
  const http = new CapturingHttpClient([jsonResponse(body, 422, JSON.stringify(body)), jsonResponse(body, 500, JSON.stringify(body))]);
  const client = new InferenceClient(http);
  for (const pending of [client.encodeTokens(protocolTarget, { text: 'secret-prompt' }), client.listModels(protocolConfig)]) {
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /code=template_error/u);
      assert.match(error.message, /draft_confidence\.py:103/u);
      assert.doesNotMatch(error.message, /private-user|secret-prompt|Traceback/u);
      return true;
    });
  }
});

test('transport failures retain their type and request identity without inventing a process exit', async () => {
  const error = Object.assign(new Error('SSE response aborted before completion.'), { code: 'ECONNRESET' });
  const http = new CapturingHttpClient([], [error]);
  await assert.rejects(new InferenceClient(http).chat({
    throughputAudit: { ...TEST_THROUGHPUT_AUDIT, requestId: 'abrupt' }, config: protocolConfig, model: 'local',
    messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 16, allowedToolNames: [], retry: false,
  }), (failure) => {
    assert.ok(failure instanceof Error && 'code' in failure);
    assert.equal(failure.code, 'ECONNRESET');
    assert.match(failure.message, /request_id=abrupt/u);
    assert.doesNotMatch(failure.message, /exited unexpectedly|OverflowError/u);
    return true;
  });
  assert.equal(http.requests.length, 1);
});

test('inference client covers chat HTTP errors and status success branches', async () => {
  await assert.rejects(
    () => new InferenceClient(new CapturingHttpClient([
      jsonResponse({ error: 'bad' }, 500, 'bad tokenize'),
    ])).encodeTokens(protocolTarget, { text: 'x' }, { retryMaxWaitMs: 0 }),
    /HTTP 500: bad tokenize/u,
  );

  await assert.rejects(
    () => new InferenceClient(new CapturingHttpClient([], [
      new HttpResponseError(500, 'bad chat'),
    ])).chat({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: protocolConfig,
      model: 'local',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      maxTokens: 16,
      retry: false,
      allowedToolNames: [],
    }),
    /HTTP 500: bad chat/u,
  );

  const okStatus = await new InferenceClient(new CapturingHttpClient([
    jsonResponse({ data: [{ id: 'local' }] }),
  ])).getStatus(protocolConfig);
  assert.deepEqual(okStatus, { ok: true, models: ['local'], error: null });

  const stringFailureStatus = await new InferenceClient(new StringThrowingHttpClient()).getStatus(protocolConfig);
  assert.deepEqual(stringFailureStatus, { ok: false, models: [], error: 'string failure' });
});

test('inference client covers usage cache, top-level thinking tokens, and top-level tool calls', async () => {
  const http = new CapturingHttpClient([], [[
    JSON.stringify({
      choices: [{
        delta: {
          content: 'answer',
          reasoning_content: 'think',
          tool_calls: [{ index: 0, id: 'top', function: { name: 'grep', arguments: '{"pattern":"x"}' } }],
        },
      }],
      usage: {
    throughput: emptyInferenceThroughput(),
        prompt_tokens: 9,
        prompt_tokens_details: { cached_tokens: 3 },
        completion_tokens: 5,
        total_tokens: 14,
        reasoning_tokens: 2,
      },
    }),
  ]]);

  const response = await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: protocolConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 16,
    retry: false,
    allowedToolNames: ['grep'],
  });

  assert.equal(response.toolCalls[0]?.id, 'top');
  assert.equal(response.usage.promptCacheTokens, 3);
  assert.equal(response.usage.promptEvalTokens, 6);
  assert.equal(response.usage.thinkingTokens, 2);
  assert.equal(response.usage.totalTokens, 14);
});

test('inference client covers prompt-token cache fallback, empty response normalization, and disabled reasoning kwargs', async () => {
  const noReasoningConfig = buildProtocolConfig();
  noReasoningConfig.Server.ModelPresets.Presets[0].Reasoning = 'off';
  const http = new CapturingHttpClient([], [
    [JSON.stringify({
      choices: [{ delta: { content: 'answer', reasoning_content: 'trace' } }],
      usage: {
    throughput: emptyInferenceThroughput(),
        prompt_tokens: 8,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 3 },
        thinking_tokens: 2,
      },
    })],
    [JSON.stringify({ choices: [] })],
  ]);
  const client = new InferenceClient(http);

  const response = await client.chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: noReasoningConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 16,
    retry: { maxWaitMs: 1 },
    allowedToolNames: [],
  });
  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(response.text, 'answer');
  assert.equal(response.reasoningText, 'trace');
  assert.equal(response.usage.promptCacheTokens, 3);
  assert.equal(response.usage.promptEvalTokens, 5);
  assert.equal(response.usage.thinkingTokens, 2);

  const empty = await client.chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config: protocolConfig,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 16,
    retry: false,
    allowedToolNames: [],
  });
  assert.equal(empty.text, '');
  assert.equal(empty.reasoningText, '');
});

test('chat requests send the active preset reasoning effort', async () => {
  const config = buildProtocolConfig();
  const preset = config.Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('default config must include an inference preset');
  preset.ReasoningEffort = 'low';

  const http = new CapturingHttpClient();
  await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.deepEqual(body.chat_template_kwargs, {
    enable_thinking: true,
    reasoning_effort: 'low',
  });
});

test('chat requests omit reasoning effort when the preset has reasoning off', async () => {
  const config = buildProtocolConfig();
  const preset = config.Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('default config must include an inference preset');
  preset.Reasoning = 'off';
  preset.ReasoningEffort = 'low';

  const http = new CapturingHttpClient();
  await new InferenceClient(http).chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config,
    model: 'local',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
  });

  const body = JSON.parse(String(http.requests[0]?.body || '{}'));
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
});

test('tool-call markup inside markdown code regions is a mention, not markup', () => {
  assert.equal(containsToolCallMarkup([
    'The dialect looks like `<tool_call>` and a full example is:',
    '```',
    '<tool_call>',
    '<function=find_text>',
    '<parameter=pattern>x</parameter>',
    '</function>',
    '</tool_call>',
    '```',
  ].join('\n')), false);
  assert.equal(containsToolCallMarkup(''), false);
  assert.equal(containsToolCallMarkup('Markup uses <function=name> without the opener.'), false);
});

test('a bare tool-call opener is markup, even unclosed or wrapping fenced parameter values', () => {
  assert.equal(containsToolCallMarkup('Let me call <tool_call><function=git>'), true);
  assert.equal(containsToolCallMarkup([
    '<tool_call>',
    '<function=write_file>',
    '<parameter=content>```js',
    'const x = 1;',
    '```</parameter>',
    '</function>',
    '</tool_call>',
  ].join('\n')), true);
  assert.equal(containsToolCallMarkup('Unclosed example:\n```\n<tool_call>'), true);
});
