import { getActiveModelPreset } from '../src/config/getters.ts';
import { tabbyTokenEncodeResponse } from './helpers/tabby-token-encode.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { ModelJson } from '../src/lib/model-json.ts';
import { JsonObjectSchema, type JsonObject, type JsonSerializable } from '../src/lib/json-types.ts';
import type { ModelRuntimePreset, SiftConfig } from '../src/config/types.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { asObject, asObjectArray, getAddressInfo } from './helpers/dashboard-http.ts';
import { buildTabbyUsage, contentFrame, sendChatCompletionSse } from './helpers/streaming-client.ts';
import { serverLogger } from '../src/status-server/server-logger.ts';
import { mockSiftConfig } from './helpers/mock-config.ts';
import { getSupportedImageExtensions } from '../src/llm-protocol/image-attachments.ts';
import { CLEAN_STREAM_STOP } from '../src/llm-protocol/types.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { toProtocolTools } from '../src/providers/inference.ts';
import {
  captureExecutingPlannerRequest,
  getRepoSearchToolNames,
  requestApprovalVerdict,
  requestContextCompactionSummary,
  requestRepoSearchPlannerProtocolAction,
  resolveRepoSearchPlannerToolDefinitions,
  serializeProtocolMessages,
  TOOL_DEFINITIONS,
  type PlannerActionResponse,
  type PlannerDerivedRequestOptions,
  type PlannerThinkingFlags,
  requestStatusUpdate,
} from '../src/repo-search/planner-protocol.ts';
import type { ChatMessage } from '../src/repo-search/planner-chat-message.ts';
import type { JsonLogger } from '../src/repo-search/types.ts';

const TEXT_ONLY_READ_DESCRIPTION = 'Read the contents of a repository file. Lines are returned numbered. Use offset/limit for large files; when you need the full file, continue with offset until complete. Lines already returned in this task are skipped automatically, and a read whose whole range was already returned is rejected. Editing or writing a file clears that history, so you can read it again to see your change.';
const PLANNER_REQUEST_DEFAULTS = {
  stage: 'planner_action',
  thinkingEnabled: false,
  reasoningContentEnabled: false,
  preserveThinking: false,
  tools: toProtocolTools(TOOL_DEFINITIONS),
  responseSchema: null,
} as const;

function readDescription(
  definitions: ReturnType<typeof resolveRepoSearchPlannerToolDefinitions>,
): string {
  const read = definitions.find((definition) => definition.function.name === 'read');
  assert.ok(read, 'read tool definition is present');
  return read.function.description ?? '';
}

type PresetOverrides = Partial<ModelRuntimePreset>;

function buildTestConfig(preset: PresetOverrides = {}): SiftConfig {
  return mockSiftConfig({
    Server: { ModelPresets: { ActivePresetId: 'default', Presets: [{ id: 'default', ...preset, IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS }] } },
  });
}

async function captureChatRequestBody(
  run: (baseUrl: string) => Promise<PlannerActionResponse>,
  responseContent = '{"action":"finish","output":"done"}',
): Promise<JsonObject> {
  let capturedBody: JsonObject | null = null;
  await withServer(
    (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBody = JsonObjectSchema.parse(parseJsonValueText(body || '{}'));
        sendChatCompletionSse(res, { choices: [{ message: { content: responseContent } }] });
      });
    },
    async (baseUrl) => {
      await run(baseUrl);
    },
  );
  return asObject(capturedBody);
}

async function withServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => (error ? reject(error) : resolve()));
  });
  try {
    const address = getAddressInfo(server);
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

/** Serves the given `/v1/chat/completions` stream frames followed by `[DONE]`. */
async function withSseFrames(frames: readonly JsonSerializable[], fn: (baseUrl: string) => Promise<void>): Promise<void> {
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    },
    fn,
  );
}

test('resolveRepoSearchPlannerToolDefinitions only emits web tool schemas when explicitly allowed', () => {
  const withoutWeb = resolveRepoSearchPlannerToolDefinitions(['grep']);
  assert.equal(
    withoutWeb.some((tool) => tool.function.name === 'web_search'),
    false,
  );
  assert.equal(
    withoutWeb.some((tool) => tool.function.name === 'web_fetch'),
    false,
  );

  const withWeb = resolveRepoSearchPlannerToolDefinitions(['grep', 'web_search', 'web_fetch']);
  assert.equal(
    withWeb.some((tool) => tool.function.name === 'web_search'),
    true,
  );
  assert.equal(
    withWeb.some((tool) => tool.function.name === 'web_fetch'),
    true,
  );
  const webSearch = withWeb.find((tool) => tool.function.name === 'web_search');
  assert.deepEqual(webSearch?.function?.parameters?.required, ['query']);
});

test('the text-only read description is byte-identical to the historical string', () => {
  assert.equal(
    readDescription(resolveRepoSearchPlannerToolDefinitions(undefined, false)),
    TEXT_ONLY_READ_DESCRIPTION,
  );
});

test('the find and ls descriptions say every file comes with its line count', () => {
  const description = (name: string) => TOOL_DEFINITIONS.find((definition) => definition.function.name === name)?.function.description ?? '';
  assert.ok(description('find').includes('Each path ends with its line count, or (binary) or a byte size for files read cannot open.'));
  assert.ok(description('ls').includes('Files end with their line count; directories do not.'));
});

test('the record_review description offers concise evidence and deviation guidance', () => {
  const [recordReview] = resolveRepoSearchPlannerToolDefinitions(['record_review']);
  const description = recordReview?.function.description ?? '';
  assert.ok(description.includes('snippet copied exactly'), description);
  assert.ok(description.includes('attempt check or run_check'), description);
  assert.ok(description.includes('A pass completes the task with no findings'), description);
  assert.ok(description.includes("deviationImpact is 'none'"), description);
  assert.ok(description.includes("'plan_updated'"), description);
});

test('TOOL_DEFINITIONS keeps the text-only read description', () => {
  assert.equal(readDescription(TOOL_DEFINITIONS), TEXT_ONLY_READ_DESCRIPTION);
});

test('the vision read description names every supported extension from the MIME map', () => {
  const description = readDescription(resolveRepoSearchPlannerToolDefinitions(undefined, true));
  assert.ok(description.startsWith(TEXT_ONLY_READ_DESCRIPTION));
  for (const extension of getSupportedImageExtensions()) {
    assert.ok(description.includes(extension), `names ${extension}`);
  }
  assert.ok(description.includes('offset` and `limit` do not apply to images'));
});

test('run backgrounds only commands that take minutes or must keep running', () => {
  const run = resolveRepoSearchPlannerToolDefinitions(['run']).find((tool) => tool.function.name === 'run');
  const description = run?.function.description ?? '';

  assert.match(description, /Pass background: true only for a command that takes minutes or must keep running for a later command/u);
  assert.ok(description.includes('Validation commands are automatically formatted'));
  assert.doesNotMatch(description, /must pass background/u);
});

test('run validation-format guidance is readable ASCII text', () => {
  const run = resolveRepoSearchPlannerToolDefinitions(['run'])
    .find((tool) => tool.function.name === 'run');
  const description = run?.function.description ?? '';
  assert.match(description, /automatic.*digest.*final output lines/u);
  assert.doesNotMatch(description, /outputMode|repeat.*identical/u);
  assert.doesNotMatch(description, /[^\x00-\x7F]/u);
});

test('repo-search tool registry exposes the pi tool surface and withholds the mutating tools', () => {
  const toolNames = getRepoSearchToolNames().sort();
  assert.deepEqual(toolNames, ['find', 'git', 'grep', 'ls', 'read', 'web_fetch', 'web_search']);
  for (const withheld of ['write', 'edit', 'run']) {
    assert.equal(toolNames.includes(withheld), false);
  }

  const definitions = resolveRepoSearchPlannerToolDefinitions();
  const read = definitions.find((tool) => tool.function.name === 'read');
  assert.deepEqual(read?.function.parameters.required, ['path']);
  const readProperties = asObject(read?.function.parameters.properties);
  assert.equal(asObject(readProperties.offset).type, 'integer');
  assert.equal(asObject(readProperties.limit).type, 'integer');

  const grep = definitions.find((tool) => tool.function.name === 'grep');
  assert.deepEqual(grep?.function.parameters.required, ['pattern']);
  const grepProperties = asObject(grep?.function.parameters.properties);
  assert.equal(asObject(grepProperties.glob).type, 'string');
  assert.equal(asObject(grepProperties.literal).type, 'boolean');

  const find = definitions.find((tool) => tool.function.name === 'find');
  assert.deepEqual(find?.function.parameters.required, ['pattern']);

  const ls = definitions.find((tool) => tool.function.name === 'ls');
  // Every ls argument is optional, so the generated schema omits `required` entirely.
  assert.equal(ls?.function.parameters.required, undefined);
  const lsProperties = asObject(ls?.function.parameters.properties);
  const paths = asObjectArray(asObject(lsProperties.path).anyOf);
  assert.deepEqual(paths.map((schema) => schema.type), ['string', 'array']);
  assert.equal(asObject(paths[1]?.items).type, 'string');
  assert.equal(asObject(lsProperties.glob).type, 'string');

  const git = definitions.find((tool) => tool.function.name === 'git');
  const gitParameters = git?.function?.parameters;
  assert.ok(gitParameters);
  assert.equal(JSON.stringify(gitParameters).includes('command'), false);
  assert.equal(JSON.stringify(gitParameters).includes('operation'), true);
  assert.equal(JSON.stringify(gitParameters).includes('ls_files'), true);
});

test('a planner abort forwards the request diagnostic once without leaking input or traceback', async () => {
  let attempts = 0;
  await withServer((_req, res) => {
    attempts++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const error = { message: 'Chat completion aborted. Please check the server console.', trace: [
      'Traceback (most recent call last):', '  File "/private/exl3/draft_confidence.py", line 103, in step',
      '    score(secret_input)', 'OverflowError: math range error',
    ] };
    res.end(`data: ${JSON.stringify({ error })}\n\n`);
  }, async (baseUrl) => {
    await assert.rejects(requestRepoSearchPlannerProtocolAction({
      throughputAudit: { ...TEST_THROUGHPUT_AUDIT_OPERATION, requestId: '6dc11af4' },
      ...PLANNER_REQUEST_DEFAULTS, config: buildTestConfig(), baseUrl, model: 'mock-model',
      messages: [{ role: 'user', content: 'secret_input' }], timeoutMs: 5000, maxTokens: 512,
    }), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /stage=planner_action/u);
      assert.match(error.message, /request_id=6dc11af4/u);
      assert.match(error.message, /OverflowError/u);
      assert.match(error.message, /draft_confidence\.py:103/u);
      assert.doesNotMatch(error.message, /secret_input|Traceback|\/private|exited unexpectedly/u);
      return true;
    });
  });
  assert.equal(attempts, 1);
});

test('requestRepoSearchPlannerProtocolAction preserves a native batch from multi-tool responses', async () => {
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      sendChatCompletionSse(res, {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'grep',
                      arguments: '{"pattern":"plan"}',
                    },
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: {
                      name: 'grep',
                      arguments: '{"pattern":"repo-search"}',
                    },
                  },
                ],
              },
            },
          ],
        });
    },
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find plan and repo-search' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      assert.equal(result.mockExhausted, false);
      assert.deepEqual(result.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        toolName: toolCall.function.name,
        args: ModelJson.parseToolArguments(toolCall.function.arguments),
      })), [
        { id: 'call_1', toolName: 'grep', args: { pattern: 'plan' } },
        { id: 'call_2', toolName: 'grep', args: { pattern: 'repo-search' } },
      ]);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction preserves a native batch from streaming multi-tool responses', async () => {
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"grep","arguments":"{\\"pattern\\":\\"plan\\"}"}},{"index":1,"function":{"name":"grep","arguments":"{\\"pattern\\":\\"repo-search\\"}"}}]}}]}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find plan and repo-search' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      assert.deepEqual(result.toolCalls.map((toolCall) => ({
        toolName: toolCall.function.name,
        args: ModelJson.parseToolArguments(toolCall.function.arguments),
      })), [
        { toolName: 'grep', args: { pattern: 'plan' } },
        { toolName: 'grep', args: { pattern: 'repo-search' } },
      ]);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction does not stop streamed content when recent tokens repeat in long output', async () => {
  const repeatedTail = '</arg_value>'.repeat(64);
  const longPrefix = Array.from({ length: 101 }, (_, index) => `anchor-${index}`).join(' ');
  const streamedText = `${longPrefix} ${repeatedTail}`;
  const events: JsonObject[] = [];

  await withSseFrames(
    [{ choices: [{ delta: { content: streamedText } }] }],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find planner' }],
        timeoutMs: 2000,
        maxTokens: 512,
        logger: {
          path: 'memory',
          write(event) {
            events.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
          },
        },
      });

      const doneEvent = events.find((event) => event.kind === 'provider_request_done');
      assert.deepEqual(doneEvent?.stop, CLEAN_STREAM_STOP);
      assert.equal(result.text, streamedText);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction does not stop streamed content for a short repeated suffix', async () => {
  const repeatedTail = '</arg_value>'.repeat(10);
  const longPrefix = Array.from({ length: 101 }, (_, index) => `anchor-${index}`).join(' ');
  const streamedText = `${longPrefix} ${repeatedTail}`;
  const events: JsonObject[] = [];

  await withSseFrames(
    [{ choices: [{ delta: { content: streamedText } }] }],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find planner' }],
        timeoutMs: 2000,
        maxTokens: 512,
        logger: {
          path: 'memory',
          write(event) {
            events.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
          },
        },
      });

      const doneEvent = events.find((event) => event.kind === 'provider_request_done');
      assert.deepEqual(doneEvent?.stop, CLEAN_STREAM_STOP);
      assert.equal(result.text, streamedText);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction leaves rawText untouched when the backend reports a loop stop', async () => {
  const events: JsonObject[] = [];

  await withSseFrames(
    [
      { choices: [{ delta: { content: '{"action":"finish","output":"done"}' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop', eos_reason: 'loop_detected' }] },
    ],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'finish' }],
        timeoutMs: 5000,
        maxTokens: 512,
        logger: {
          path: 'memory',
          write(event) {
            events.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
          },
        },
      });

      assert.equal(result.stop.backendEosReason, 'loop_detected');
      assert.equal(result.rawText, '{"action":"finish","output":"done"}');
      assert.equal(result.text, '{"action":"finish","output":"done"}');
      const doneEvent = events.find((event) => event.kind === 'provider_request_done');
      assert.deepEqual(doneEvent?.stop, { backendEosReason: 'loop_detected', finishReason: 'stop' });
    },
  );
});

test('requestRepoSearchPlannerProtocolAction carries a non-loop backend eos_reason without a notice prefix', async () => {
  const events: JsonObject[] = [];

  await withSseFrames(
    [
      { choices: [{ delta: { content: '{"action":"finish","output":"done"}' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop', eos_reason: 'stop_token' }] },
    ],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'finish' }],
        timeoutMs: 5000,
        maxTokens: 512,
        logger: {
          path: 'memory',
          write(event) {
            events.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
          },
        },
      });

      assert.equal(result.stop.backendEosReason, 'stop_token');
      assert.equal(result.rawText, '{"action":"finish","output":"done"}');
      const doneEvent = events.find((event) => event.kind === 'provider_request_done');
      assert.deepEqual(doneEvent?.stop, { backendEosReason: 'stop_token', finishReason: 'stop' });
    },
  );
});

test('requestRepoSearchPlannerProtocolAction ignores removed legacy timings when usage is absent', async () => {
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"{\\"action\\":\\"finish\\",\\"output\\":\\"done\\"}"}}]}\n\n');
        setTimeout(() => {
          res.write(
            'data: {"choices":[{"delta":{}}],"timings":{"cache_n":20,"prompt_n":10,"prompt_ms":30.5,"prompt_per_second":327.86,"predicted_n":4,"predicted_ms":18.75,"predicted_per_second":213.33},"__verbose":{"tokens_predicted":4,"timings":{"cache_n":20,"prompt_n":10,"prompt_ms":30.5,"prompt_per_second":327.86,"predicted_n":4,"predicted_ms":18.75,"predicted_per_second":213.33}}}\n\n',
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }, 20);
      }, 20);
    },
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'finish' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      assert.equal(result.promptEvalTokens, null);
      assert.ok((result.promptEvalDurationMs ?? -1) >= 0);
      assert.ok((result.generationDurationMs ?? -1) >= 0);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction aborts an in-flight streaming request', async () => {
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('data: {"choices":[{"delta":{"content":"{\\"action\\":\\"finish"}}]}\n\n');
    },
    async (baseUrl) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Repo search prompt exceeded 20 ms. Please try again.')), 20);
      try {
        await assert.rejects(
          () =>
            requestRepoSearchPlannerProtocolAction({
              throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
              ...PLANNER_REQUEST_DEFAULTS,
              config: buildTestConfig(),
              baseUrl,
              model: 'mock-model',
              messages: [{ role: 'user', content: 'finish slowly' }],
              timeoutMs: 5000,
              maxTokens: 512,
              abortSignal: controller.signal,
            }),
          /Repo search prompt exceeded 20 ms\. Please try again\./u,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  );
});

test('requestRepoSearchPlannerProtocolAction sends native tools without response format or grammar', async () => {
  let capturedBody: JsonObject | null = null;
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBody = JsonObjectSchema.parse(parseJsonValueText(body || '{}'));
        sendChatCompletionSse(res, {
            choices: [{ message: { content: '{"action":"finish","output":"done"}' } }],
          });
      });
    },
    async (baseUrl) => {
      await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find plan and repo-search' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      const captured = asObject(capturedBody);
      assert.equal('response_format' in captured, false);
      assert.match(JSON.stringify(captured.tools), /"name":"git"/u);
      assert.equal(captured.parallel_tool_calls, true);
      assert.equal('grammar' in captured, false);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction forwards native EXL3 tools without planner structured output', async () => {
  let capturedBody: JsonObject | null = null;
  await withServer(
    (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBody = JsonObjectSchema.parse(parseJsonValueText(body || '{}'));
        sendChatCompletionSse(res, {
            choices: [{ message: { content: '{"action":"finish","output":"done"}' } }],
          });
      });
    },
    async (baseUrl) => {
      await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig({ Backend: 'exl3' }),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find plan and repo-search' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      const captured = asObject(capturedBody);
      assert.equal('response_format' in captured, false);
      assert.match(JSON.stringify(captured.tools), /"name":"git"/u);
      assert.equal('cache_prompt' in captured, false);
      assert.equal('id_slot' in captured, false);
    },
  );
});

test('requestRepoSearchPlannerProtocolAction sends and returns provided native tool definitions', async () => {
  let capturedBody: JsonObject | null = null;
  let plannerResponse: PlannerActionResponse | null = null;
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBody = JsonObjectSchema.parse(parseJsonValueText(body || '{}'));
        sendChatCompletionSse(res, {
          choices: [{ message: { tool_calls: [{ id: 'call_search_symbol_0', type: 'function', function: { name: 'search_symbol', arguments: '{"symbol":"buildPlanner"}' } }] } }],
        });
      });
    },
    async (baseUrl) => {
      plannerResponse = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'find symbol' }],
        timeoutMs: 5000,
        maxTokens: 512,
        tools: toProtocolTools([
          {
            kind: 'tool',
            type: 'function',
            argumentSchema: JsonObjectSchema,
            exampleArgs: { symbol: 'buildPlanner' },
            function: {
              name: 'search_symbol',
              description: 'search symbols',
              parameters: {
                type: 'object',
                properties: { symbol: { type: 'string' } },
                required: ['symbol'],
              },
            },
          },
        ]),
      });

      const captured = asObject(capturedBody);
      const toolsText = JSON.stringify(captured.tools || {});
      assert.match(toolsText, /search_symbol/u);
      assert.doesNotMatch(toolsText, /run_repo_cmd/u);
      assert.match(toolsText, /"parameters":\{"type":"object"/u);
      assert.equal('response_format' in captured, false);
      assert.equal(plannerResponse.toolCalls[0]?.id, 'call_search_symbol_0');
      assert.equal(plannerResponse.toolCalls[0]?.function.name, 'search_symbol');
    },
  );
});

test('requestRepoSearchPlannerProtocolAction sends the active preset sampler values, not hardcoded planner values', async () => {
  const config = buildTestConfig({
    Temperature: 0.42,
    TopP: 0.9,
    TopK: 33,
    MinP: 0.05,
    PresencePenalty: 0.7,
    RepetitionPenalty: 1.1,
  });

  const captured = await captureChatRequestBody((baseUrl) => requestRepoSearchPlannerProtocolAction({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    ...PLANNER_REQUEST_DEFAULTS,
    config,
    baseUrl,
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    maxTokens: 2048,
    thinkingEnabled: false,
    reasoningContentEnabled: false,
    preserveThinking: false,
  }));

  assert.equal(captured.temperature, 0.42);
  assert.equal(captured.top_p, 0.9);
  assert.equal(captured.top_k, 33);
  assert.equal(captured.min_p, 0.05);
  assert.equal(captured.presence_penalty, 0.7);
  assert.equal(captured.max_tokens, 2048);
});

test('a status update repeats the planner request byte for byte and adds only its question', async () => {
  const flags: PlannerThinkingFlags = { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true };
  const tools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
  const messages = serializeProtocolMessages([
    { role: 'system', content: 'system' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
    { role: 'assistant', content: '', reasoning_content: 'think', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
    { role: 'tool', content: 'result', tool_call_id: 'call_1' },
  ], true);
  const capture = (executingFlags: PlannerThinkingFlags): ReturnType<typeof captureChatRequestBody> => captureChatRequestBody((baseUrl) => requestStatusUpdate({
    config: buildTestConfig(), baseUrl, model: 'test-model', throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    executing: captureExecutingPlannerRequest(messages, executingFlags, tools, 1_000),
    instruction: 'Say what you are doing.', abortSignal: new AbortController().signal,
  }), 'Reading on.');
  const captured = await capture(flags);
  assert.equal(JSON.stringify(captured.messages), JSON.stringify([...messages, { role: 'user', content: 'Say what you are doing.' }]));
  assert.equal(JSON.stringify(captured.tools), JSON.stringify(tools));
  assert.deepEqual([captured.tool_choice, captured.max_tokens], ['none', 60]);

  // Templates write the thinking flag and the effort at the head of the prompt, so both must be the planner's own.
  const planner = await captureChatRequestBody((baseUrl) => requestRepoSearchPlannerProtocolAction({
    ...PLANNER_REQUEST_DEFAULTS, config: buildTestConfig(), baseUrl, model: 'test-model', throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    messages, tools, timeoutMs: 5000, maxTokens: 2048, ...flags,
  }));
  assert.deepEqual(captured.chat_template_kwargs, planner.chat_template_kwargs);
  assert.partialDeepStrictEqual(captured.chat_template_kwargs, { enable_thinking: true });
  assert.equal(captured.response_prefix, '\n</think>\n\n', 'the block the template opened is closed, so the reply does not think');
  const unthinking = await capture({ thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false });
  assert.partialDeepStrictEqual(unthinking.chat_template_kwargs, { enable_thinking: false });
  assert.equal(unthinking.response_prefix, undefined, 'a template without thinking opens no block');
});

test('a status update ends with its command', async () => {
  const command = new AbortController();
  await withServer(
    (_req, _res) => { command.abort(new Error('command over')); },
    async (baseUrl) => {
      await assert.rejects(requestStatusUpdate({
        config: buildTestConfig(), baseUrl, model: 'test-model', throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        executing: captureExecutingPlannerRequest(serializeProtocolMessages([{ role: 'user', content: 'q' }], true),
          { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true }, [], 10),
        instruction: 'Say.', abortSignal: command.signal,
      }), /command over/u);
    },
  );
});

test('a status update has five seconds to read its prompt, though its 60 tokens alone would allow three', async () => {
  let response: PlannerActionResponse | null = null;
  await withServer(
    (_req, res) => { setTimeout(() => { sendChatCompletionSse(res, { choices: [{ message: { content: 'Reading on.' } }] }); }, 5_000); },
    async (baseUrl) => {
      response = await requestStatusUpdate({
        config: buildTestConfig(), baseUrl, model: 'test-model', throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        executing: captureExecutingPlannerRequest(serializeProtocolMessages([{ role: 'user', content: 'q' }], true),
          { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true }, [], 10),
        instruction: 'Say.', abortSignal: new AbortController().signal,
      });
    },
  );
  assert.partialDeepStrictEqual(response, { text: 'Reading on.' });
});

test('a status update gives up after ten seconds in total, even while the engine still sends something', async () => {
  const startedAt = performance.now();
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const trickle = setInterval(() => { res.write(`data: ${contentFrame('.')}\n\n`); }, 1_000);
      res.on('close', () => { clearInterval(trickle); });
    },
    async (baseUrl) => {
      await assert.rejects(requestStatusUpdate({
        config: buildTestConfig(), baseUrl, model: 'test-model', throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        executing: captureExecutingPlannerRequest(serializeProtocolMessages([{ role: 'user', content: 'q' }], true),
          { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true }, [], 10),
        instruction: 'Say.', abortSignal: new AbortController().signal,
      }));
    },
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs >= 9_500 && elapsedMs < 13_000, `gave up after ${elapsedMs} ms`);
});

test('derived planner requests reject every cache-contract divergence before logging or HTTP', async () => {
  let requestCount = 0;
  const loggerEvents: JsonObject[] = [];
  await withServer(
    (_req, res) => {
      requestCount += 1;
      sendChatCompletionSse(res, { choices: [{ message: { content: 'unexpected' } }] });
    },
    async (baseUrl) => {
      const flags: PlannerThinkingFlags = {
        thinkingEnabled: true,
        reasoningContentEnabled: true,
        preserveThinking: true,
      };
      const tools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
      const history: ChatMessage[] = [{ role: 'user', content: 'same request' }];
      const messages = serializeProtocolMessages(history, true);
      const cachePrefix = captureExecutingPlannerRequest(messages, flags, tools, 1_000);
      const logger: JsonLogger = {
            path: 'test',
            write(event) {
              loggerEvents.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
            },
      };
      const common = {
        config: buildTestConfig(),
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        baseUrl,
        model: 'test-model',
        timeoutMs: 5_000,
        maxTokens: 128,
        stage: 'terminal_synthesis',
        toolChoice: 'none',
        responseSchema: null,
        cachePrefix,
        logger,
      } as const;
      const cases: Array<{ options: PlannerDerivedRequestOptions; error: RegExp }> = [
        {
          options: { ...common, messages: [{ role: 'user', content: 'different' }], ...flags, tools },
          error: /terminal_synthesis prompt-cache contract violated: message 0 diverged/u,
        },
        {
          options: { ...common, messages, ...flags, tools: [] },
          error: /terminal_synthesis prompt-cache contract violated: tools diverged/u,
        },
        {
          options: { ...common, stage: 'status_update', messages, ...flags, thinkingEnabled: false, tools },
          error: /status_update prompt-cache contract violated: thinkingEnabled diverged/u,
        },
        {
          options: { ...common, messages, ...flags, thinkingEnabled: false, tools },
          error: /terminal_synthesis prompt-cache contract violated: thinkingEnabled diverged/u,
        },
        {
          options: { ...common, messages, ...flags, reasoningContentEnabled: false, tools },
          error: /terminal_synthesis prompt-cache contract violated: reasoningContentEnabled diverged/u,
        },
        {
          options: { ...common, messages, ...flags, preserveThinking: false, tools },
          error: /terminal_synthesis prompt-cache contract violated: preserveThinking diverged/u,
        },
      ];

      for (const current of cases) {
        await assert.rejects(
          requestRepoSearchPlannerProtocolAction(current.options),
          current.error,
        );
      }
    },
  );

  assert.equal(requestCount, 0);
  assert.equal(loggerEvents.some((event) => event.kind === 'provider_request_start'), false);
});

test('requestApprovalVerdict uses the dedicated non-thinking operation cap', async () => {
  const captured = await captureChatRequestBody((baseUrl) => {
    const config = buildTestConfig({ BaseUrl: baseUrl });
    getActiveModelPreset(config).BaseUrl = baseUrl;
    return requestApprovalVerdict({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl,
      model: 'test-model',
      reviewRequest: 'ok?',
      tools: toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['run'])),
      flags: {
        thinkingEnabled: false,
        reasoningContentEnabled: false,
        preserveThinking: false,
      },
      timeoutMs: 5000,
    });
  }, '{"verdict":"approve","reason":"ok"}');

  assert.equal(captured.max_tokens, 512);
});

test('an approval verdict budgets from its own short prompt, not the agent prompt that proposed the call', async () => {
  const captured = await captureChatRequestBody((baseUrl) => {
    const config = buildTestConfig({ BaseUrl: baseUrl, NumCtx: 155_000 });
    getActiveModelPreset(config).BaseUrl = baseUrl;
    getActiveModelPreset(config).NumCtx = 155_000;
    return requestApprovalVerdict({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl,
      model: 'test-model',
      // However full the agent's window is, the verdict prompt is the approver prompt and one call.
      reviewRequest: 'ok?',
      tools: toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['run'])),
      flags: {
        thinkingEnabled: false,
        reasoningContentEnabled: false,
        preserveThinking: false,
      },
      timeoutMs: 5000,
    });
  }, '{"verdict":"approve","reason":"ok"}');

  assert.equal(captured.max_tokens, 512);
});

test('requestApprovalVerdict uses the dedicated thinking operation cap', async () => {
  const captured = await captureChatRequestBody((baseUrl) => {
    const config = buildTestConfig({ BaseUrl: baseUrl });
    getActiveModelPreset(config).BaseUrl = baseUrl;
    return requestApprovalVerdict({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl,
      model: 'test-model',
      reviewRequest: 'ok?',
      tools: toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['run'])),
      flags: {
        thinkingEnabled: true,
        reasoningContentEnabled: true,
        preserveThinking: true,
      },
      timeoutMs: 5000,
    });
  }, '{"verdict":"approve","reason":"ok"}');

  assert.equal(captured.max_tokens, 1_536);
});

test('approval verdicts are priced without network tokenization', async () => {
  let tokenizeRequestCount = 0;
  await withServer(
    (req, res) => {
      if (req.url === '/v1/token/encode') {
        tokenizeRequestCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(tabbyTokenEncodeResponse(10)));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const config = buildTestConfig({ BaseUrl: baseUrl });
      getActiveModelPreset(config).BaseUrl = baseUrl;
      await requestApprovalVerdict({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        config,
        baseUrl,
        model: 'test-model',
        reviewRequest: 'ok?',
        tools: [],
        flags: { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false },
        timeoutMs: 5000,
        mockResponses: [{ content: '{"verdict":"approve","reason":"ok"}' }],
      });
    },
  );

  assert.equal(tokenizeRequestCount, 0);
});

test('captureExecutingPlannerRequest rejects a prompt token count that is not a non-negative integer', () => {
  const flags = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };
  for (const promptTokenCount of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => captureExecutingPlannerRequest([], flags, [], promptTokenCount),
      /promptTokenCount must be a non-negative integer/u,
    );
  }
});

test('context compaction branches from an actual preceding planner request', async () => {
  const capturedBodies: JsonObject[] = [];
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        capturedBodies.push(JsonObjectSchema.parse(parseJsonValueText(body || '{}')));
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: capturedBodies.length === 1 ? 'planner response' : 'SUMMARY TEXT' } }],
        })}\n\n`);
        res.write(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
          + '"usage":{"prompt_tokens":338,"prompt_tokens_details":{"cached_tokens":321}},'
          + '"timings":{"cache_n":321,"prompt_n":17}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    },
    async (baseUrl) => {
      const plannerHistory: ChatMessage[] = [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer', reasoning_content: 'old reasoning' },
      ];
      const branchHistory = plannerHistory.slice(0, 2);
      const instruction = 'summarize now';
      const tools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
      const flags: PlannerThinkingFlags = {
        thinkingEnabled: false,
        reasoningContentEnabled: true,
        preserveThinking: false,
      };
      const serializedPlanner = serializeProtocolMessages(plannerHistory, true);
      await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        config: buildTestConfig({ Backend: 'exl3' }),
        baseUrl,
        model: 'mock-model',
        messages: serializedPlanner,
        timeoutMs: 5000,
        maxTokens: 512,
        ...flags,
        stage: 'planner_action',
        responseSchema: null,
        tools,
      });
      const executing = captureExecutingPlannerRequest(serializedPlanner, flags, tools, 1_000);
      const response = await requestContextCompactionSummary({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        config: buildTestConfig({ Backend: 'exl3' }),
        baseUrl,
        model: 'mock-model',
        messages: branchHistory,
        instruction,
        cacheOrigin: { kind: 'planner', executing },
        timeoutMs: 5000,
        maxTokens: 512,
        reasoningBudgetTokens: 342,
      });

      assert.equal(capturedBodies.length, 2);
      const plannerBody = asObject(capturedBodies[0]);
      const body = asObject(capturedBodies[1]);
      const plannerMessages = asObjectArray(plannerBody.messages);
      const requestMessages = asObjectArray(body.messages);
      assert.deepEqual(requestMessages.slice(0, branchHistory.length), plannerMessages.slice(0, branchHistory.length));
      assert.deepEqual(requestMessages.at(-1), { role: 'user', content: instruction });
      assert.equal('cache_prompt' in body, false);
      assert.equal('id_slot' in body, false);
      assert.deepEqual(body.tools, tools);
      assert.equal(body.tool_choice, 'none');
      assert.equal(body.response_format, undefined);
      assert.equal(response.promptCacheTokens, 321);
      assert.equal(response.promptEvalTokens, 17);
    },
  );
});

test('context compaction rejects a branch that diverges from its executing planner request before HTTP', async () => {
  let requestCount = 0;
  await withServer(
    (_req, res) => {
      requestCount += 1;
      sendChatCompletionSse(res, { choices: [{ message: { content: 'unexpected' } }] });
    },
    async (baseUrl) => {
      const flags: PlannerThinkingFlags = {
        thinkingEnabled: false,
        reasoningContentEnabled: false,
        preserveThinking: false,
      };
      const tools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
      const executingMessages = serializeProtocolMessages([{ role: 'system', content: 'original' }], false);
      const executing = captureExecutingPlannerRequest(executingMessages, flags, tools, 1_000);

      await assert.rejects(
        requestContextCompactionSummary({
          throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
          config: buildTestConfig(),
          baseUrl,
          model: 'mock-model',
          messages: [{ role: 'system', content: 'different' }],
          instruction: 'summarize now',
          cacheOrigin: { kind: 'planner', executing },
          timeoutMs: 5000,
          maxTokens: 512,
          reasoningBudgetTokens: 342,
        }),
        /context_compaction prompt-cache branch violated: message 0 diverged/u,
      );
    },
  );
  assert.equal(requestCount, 0);
});

test('first compaction request explicitly starts a new cache epoch', async () => {
  const flags: PlannerThinkingFlags = {
    thinkingEnabled: false,
    reasoningContentEnabled: false,
    preserveThinking: false,
  };
  const tools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
  const captured = await captureChatRequestBody((baseUrl) => requestContextCompactionSummary({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config: buildTestConfig(),
    baseUrl,
    model: 'mock-model',
    messages: [{ role: 'system', content: 'system' }],
    instruction: 'summarize now',
    cacheOrigin: { kind: 'new_epoch', flags, tools },
    timeoutMs: 5000,
    maxTokens: 512,
    reasoningBudgetTokens: 342,
  }), 'SUMMARY TEXT');

  assert.equal('id_slot' in captured, false);
  assert.deepEqual(captured.tools, tools);
  assert.equal(captured.tool_choice, 'none');
  assert.equal('cache_prompt' in captured, false);
});

test('requestRepoSearchPlannerProtocolAction hard-fails on json_schema rejection without fallback retry', async () => {
  let requestCount = 0;
  await withServer(
    (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      requestCount += 1;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'response_format json_schema unsupported' },
        }),
      );
    },
    async (baseUrl) => {
      await assert.rejects(
        () =>
          requestRepoSearchPlannerProtocolAction({
            throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
            ...PLANNER_REQUEST_DEFAULTS,
            config: buildTestConfig(),
            baseUrl,
            model: 'mock-model',
            messages: [{ role: 'user', content: 'find plan and repo-search' }],
            timeoutMs: 5000,
            maxTokens: 512,
          }),
        /HTTP 400/u,
      );
      assert.equal(requestCount, 1);
    },
  );
});

import {
  isRepoSearchNativeToolName,
  sanitizeNonInteractiveAllowedTools,
} from '../src/repo-search/planner-protocol.ts';
import { INTERACTIVE_REPO_TOOL_NAMES } from '../src/planner-protocol/repo-search.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';
import { UPGRADED_PRESET_FIELDS } from './helpers/stored-preset-fields.ts';

test('interactive tool names extend the exposed surface with write, edit, run', () => {
  assert.deepEqual(
    [...INTERACTIVE_REPO_TOOL_NAMES],
    ['read', 'grep', 'find', 'ls', 'git', 'web_search', 'web_fetch', 'write', 'edit', 'run'],
  );
});

test('native tool name check covers the full registry', () => {
  assert.equal(isRepoSearchNativeToolName('write'), true);
  assert.equal(isRepoSearchNativeToolName('edit'), true);
  assert.equal(isRepoSearchNativeToolName('run'), true);
  assert.equal(isRepoSearchNativeToolName('git'), true);
  assert.equal(isRepoSearchNativeToolName('nonsense'), false);
});

test('resolver returns definitions for interactive names', () => {
  const names = resolveRepoSearchPlannerToolDefinitions([...INTERACTIVE_REPO_TOOL_NAMES])
    .map((definition) => definition.function.name);
  assert.ok(names.includes('write') && names.includes('edit') && names.includes('run'));
});

test('sanitizer strips mutating tools from non-interactive allowed lists', () => {
  assert.deepEqual(sanitizeNonInteractiveAllowedTools(['read', 'write', 'run', 'git']), ['read', 'git']);
  assert.equal(sanitizeNonInteractiveAllowedTools(undefined), undefined);
});

test('requestRepoSearchPlannerProtocolAction reports a backend loop stop', async () => {
  await withSseFrames(
    [
      { choices: [{ delta: { content: 'partial answer' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop', eos_reason: 'loop_detected' }] },
    ],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'finish' }],
        timeoutMs: 5000,
        maxTokens: 512,
      });

      assert.deepEqual(result.stop, { backendEosReason: 'loop_detected', finishReason: 'stop' });
    },
  );
});

test('requestRepoSearchPlannerProtocolAction carries and logs a max-token finish_reason', async () => {
  const events: JsonObject[] = [];

  await withSseFrames(
    [
      { choices: [{ delta: { content: 'partial answer' } }] },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ],
    async (baseUrl) => {
      const result = await requestRepoSearchPlannerProtocolAction({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        ...PLANNER_REQUEST_DEFAULTS,
        config: buildTestConfig(),
        baseUrl,
        model: 'mock-model',
        messages: [{ role: 'user', content: 'finish' }],
        timeoutMs: 5000,
        maxTokens: 512,
        logger: {
          path: 'memory',
          write(event) {
            events.push(JsonObjectSchema.parse(parseJsonValueText(JSON.stringify(event))));
          },
        },
      });

      assert.deepEqual(result.stop, { backendEosReason: null, finishReason: 'length' });
      assert.equal(result.rawText, 'partial answer');
      const doneEvent = events.find((event) => event.kind === 'provider_request_done');
      assert.deepEqual(doneEvent?.stop, { backendEosReason: null, finishReason: 'length' });
    },
  );
});

test('mock planner responses can declare a max-token finish_reason', async () => {
  const result = await requestRepoSearchPlannerProtocolAction({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    ...PLANNER_REQUEST_DEFAULTS,
    config: buildTestConfig(),
    baseUrl: DEAD_BASE_URL,
    model: 'mock-model',
    messages: [{ role: 'user', content: 'finish' }],
    timeoutMs: 5000,
    maxTokens: 512,
    mockResponses: [{ content: 'cut off', finishReason: 'length' }],
    mockResponseIndex: 0,
  });

  assert.deepEqual(result.stop, { backendEosReason: null, finishReason: 'length' });
});

test('every planner-protocol request audits under the operation identity stamped with its own stage', async (t) => {
  const errors = t.mock.method(serverLogger, 'error', () => {});
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        // The backend's reported decode rate disagrees with its own count and time, so each
        // physical request produces exactly one red decode line carrying the caller's identity.
        sendChatCompletionSse(res, {
          choices: [{ message: { content: '{"verdict":"approve","reason":"ok"}' } }],
          usage: { ...buildTabbyUsage({ promptTokens: 100, completionTokens: 20 }), completion_tokens_per_sec: 40 },
        });
      });
    },
    async (baseUrl) => {
      const config = buildTestConfig({ BaseUrl: baseUrl });
      getActiveModelPreset(config).BaseUrl = baseUrl;
      const flags: PlannerThinkingFlags = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };
      const tools = toProtocolTools(TOOL_DEFINITIONS);
      await requestRepoSearchPlannerProtocolAction({
        ...PLANNER_REQUEST_DEFAULTS,
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        config,
        baseUrl,
        model: 'test-model',
        messages: [{ role: 'user', content: 'hi' }],
        timeoutMs: 5000,
        maxTokens: 64,
      });
      await requestApprovalVerdict({
        throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
        config,
        baseUrl,
        model: 'test-model',
        reviewRequest: 'ok?',
        tools,
        flags,
        timeoutMs: 5000,
      });
    },
  );

  const lines = errors.mock.calls.map((call) => `${call.arguments[0]?.event ?? ''} ${call.arguments[0]?.fields ?? ''}`);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0] ?? '', /^throughput_mismatch .*operation=summary  operation_id=test-operation  stage=planner_action  scope=request  metric=decode/u);
  assert.match(lines[1] ?? '', /^throughput_mismatch .*stage=approval_verdict  scope=request  metric=decode/u);
  assert.equal(errors.mock.calls[0]?.arguments[0]?.id, TEST_THROUGHPUT_AUDIT_OPERATION.requestId);
});
