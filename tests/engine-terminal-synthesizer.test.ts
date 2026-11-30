import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { asObjectArray, getAddressInfo } from './helpers/dashboard-http.ts';

import { ProgressReporter } from '../src/repo-search/engine/progress-reporter.ts';
import { TerminalSynthesizer } from '../src/repo-search/engine/terminal-synthesizer.ts';
import { TokenUsageTracker } from '../src/repo-search/engine/token-usage.ts';
import type { JsonLogger, RepoSearchProgressEvent } from '../src/repo-search/types.ts';
import { JsonObjectSchema, type JsonObject, type JsonSerializable } from '../src/lib/json-types.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { SilentProgressWriter } from '../src/lib/progress-writer.ts';
import { CollectingProgressWriter } from './helpers/collecting-progress-writer.ts';
import {
  captureExecutingPlannerRequest,
  serializeProtocolMessages,
  type PlannerResponseConstraint,
} from '../src/repo-search/planner-protocol.ts';
import type { ChatMessage } from '../src/repo-search/planner-chat-message.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';
import { buildTabbyUsage, sendChatCompletionSse } from './helpers/streaming-client.ts';
import { buildAnswerRepairInstruction, buildTerminalSynthesisInstruction } from '../src/repo-search/prompts.ts';
import { PromptTokenCounter } from '../src/providers/prompt-token-counter.ts';
import { CHAT_MESSAGE_DRIFT_TOKENS } from '../src/providers/chat-prompt-tokens.ts';
import { preflightPlannerPromptBudget } from '../src/repo-search/prompt-budget.ts';
import { mockOfflineSiftConfig, mockSiftConfig } from './helpers/mock-config.ts';
import { countFakeTokens, FakeTabbyLauncher } from './helpers/in-process-tabby.ts';
import { acquireChildPortLease } from './helpers/test-endpoints.ts';
import { resolveFinalGenerationTokenLimit } from '../src/lib/context-token-budget.ts';

function makeSynthesizer(tokenUsage: TokenUsageTracker): TerminalSynthesizer {
  return new TerminalSynthesizer({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    baseUrl: 'http://127.0.0.1:9', // never contacted in mock mode
    model: 'mock-model',
    timeoutMs: 1_000,
    config: mockOfflineSiftConfig(),
    useEstimatedTokensOnly: true,
    totalContextTokens: 32_000,
    streamFinishAsAnswer: false,
    logger: null,
    progress: new ProgressReporter({
      progressWriter: new SilentProgressWriter<RepoSearchProgressEvent>(),
      taskId: 't1',
      maxTurns: 45,
      taskStartedAt: Date.now(),
    }),
    tokenUsage,
    promptTokenCounter: new PromptTokenCounter(),
  });
}

function makeCollectingSynthesizer(
  tokenUsage: TokenUsageTracker,
  progressEvents: RepoSearchProgressEvent[],
): TerminalSynthesizer {
  return new TerminalSynthesizer({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    baseUrl: 'http://127.0.0.1:9', // never contacted in mock mode
    model: 'mock-model',
    timeoutMs: 1_000,
    config: mockOfflineSiftConfig(),
    useEstimatedTokensOnly: true,
    totalContextTokens: 32_000,
    streamFinishAsAnswer: false,
    logger: null,
    progress: new ProgressReporter({
      progressWriter: new CollectingProgressWriter(progressEvents),
      taskId: 't1',
      maxTurns: 45,
      taskStartedAt: Date.now(),
    }),
    tokenUsage,
    promptTokenCounter: new PromptTokenCounter(),
  });
}

function makeStreamingSynthesizer(options: {
  tokenUsage: TokenUsageTracker;
  baseUrl: string;
  progressEvents: RepoSearchProgressEvent[];
  loggerEvents: Array<Record<string, JsonSerializable>>;
}): TerminalSynthesizer {
  const logger: JsonLogger = {
    path: 'memory',
    write(event): void {
      options.loggerEvents.push(event);
    },
  };
  return new TerminalSynthesizer({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    baseUrl: options.baseUrl,
    model: 'mock-model',
    timeoutMs: 1_000,
    config: mockOfflineSiftConfig(),
    // Estimate-only: the stub server serves chat completions, not /tokenize.
    useEstimatedTokensOnly: true,
    totalContextTokens: 32_000,
    streamFinishAsAnswer: true,
    logger,
    progress: new ProgressReporter({
      progressWriter: new CollectingProgressWriter(options.progressEvents),
      taskId: 't1',
      maxTurns: 45,
      taskStartedAt: Date.now(),
    }),
    tokenUsage: options.tokenUsage,
    promptTokenCounter: new PromptTokenCounter(),
  });
}

function parseRequestBody(body: string): JsonObject {
  return JsonObjectSchema.parse(parseJsonValueText(body || '{}'));
}

async function startSseServer(chunks: string[], requestBodies: JsonObject[] = []): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requestBodies.push(parseRequestBody(body));
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of chunks) {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return server;
}

async function startErrorServer(statusCode: number, responseBody: string, requestBodies: JsonObject[]): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    assert.equal(request.url, '/v1/chat/completions');
    let requestBody = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { requestBody += chunk; });
    request.on('end', () => {
      requestBodies.push(parseRequestBody(requestBody));
      response.writeHead(statusCode, { 'content-type': 'text/plain' });
      response.end(responseBody);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return server;
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function getBaseUrl(server: http.Server): string {
  const address = getAddressInfo(server);
  return `http://127.0.0.1:${address.port}`;
}

const SYNTHESIS_MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'system' },
  { role: 'user', content: 'q' },
  {
    role: 'assistant',
    content: 'checking evidence',
    tool_calls: [{
      id: 'call-1',
      type: 'function',
      function: { name: 'read', arguments: '{"path":"src/example.ts"}' },
    }],
  },
  { role: 'tool', content: 'evidence', tool_call_id: 'call-1' },
];
const SYNTHESIS_FLAGS = {
  thinkingEnabled: false,
  reasoningContentEnabled: false,
  preserveThinking: false,
} as const;

function synthesisInput() {
  return {
    taskId: 't1',
    reason: 'max_turns',
    instruction: buildTerminalSynthesisInstruction('max_turns'),
    responseConstraint: { responseSchema: null },
    messages: SYNTHESIS_MESSAGES,
    executing: captureExecutingPlannerRequest(
      serializeProtocolMessages(SYNTHESIS_MESSAGES, SYNTHESIS_FLAGS.reasoningContentEnabled),
      SYNTHESIS_FLAGS,
      [],
      1_000,
    ),
    turnsUsed: 3,
    mockResponseIndex: 0,
  };
}

test('synthesize returns the first non-empty mock response', async () => {
  const tokenUsage = new TokenUsageTracker(undefined);
  const synthesizer = makeSynthesizer(tokenUsage);
  const result = await synthesizer.synthesize({
    ...synthesisInput(),
    mockResponses: [{ content: 'synthesized answer' }],
  });
  assert.equal(result.finalOutput, 'synthesized answer');
  assert.ok(tokenUsage.snapshot().outputTokens > 0);
});

test('synthesize retries past empty responses', async () => {
  const synthesizer = makeSynthesizer(new TokenUsageTracker(undefined));
  const result = await synthesizer.synthesize({
    ...synthesisInput(),
    mockResponses: [{ content: '' }, { content: 'second try answer' }],
  });
  assert.equal(result.finalOutput, 'second try answer');
});

test('synthesize hard-fails after three unusable attempts', async () => {
  const synthesizer = makeSynthesizer(new TokenUsageTracker(undefined));
  await assert.rejects(
    synthesizer.synthesize({
      ...synthesisInput(),
      mockResponses: [],
    }),
    /Terminal synthesis produced no usable output after 3 attempts/u,
  );
});

test('synthesize streams answer progress and logs the result for a real SSE response', async () => {
  const requestBodies: JsonObject[] = [];
  const server = await startSseServer(['stream ', 'answer'], requestBodies);
  try {
    const tokenUsage = new TokenUsageTracker(undefined);
    const progressEvents: RepoSearchProgressEvent[] = [];
    const loggerEvents: Array<Record<string, JsonSerializable>> = [];
    const synthesizer = makeStreamingSynthesizer({
      tokenUsage,
      baseUrl: getBaseUrl(server),
      progressEvents,
      loggerEvents,
    });
    const result = await synthesizer.synthesize({
      ...synthesisInput(),
    });
    assert.equal(result.finalOutput, 'stream answer');
    assert.ok(progressEvents.some((event) => event.kind === 'answer' && event.answerText === 'stream answer'));
    assert.ok(loggerEvents.some((event) => event.kind === 'task_terminal_synthesis_requested'));
    assert.ok(loggerEvents.some((event) => event.kind === 'task_terminal_synthesis_result' && event.attempt === 1));
    assert.ok(tokenUsage.snapshot().outputTokens > 0);
    assert.equal(requestBodies.length, 1);
    const requestMessages = asObjectArray(requestBodies[0].messages);
    assert.deepEqual(requestMessages.slice(0, SYNTHESIS_MESSAGES.length), [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'checking evidence',
        tool_calls: [{
          id: 'call-1',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"src/example.ts"}' },
        }],
      },
      { role: 'tool', content: 'evidence', tool_call_id: 'call-1' },
    ]);
    assert.deepEqual(
      requestMessages.map((message) => message.role),
      ['system', 'user', 'assistant', 'tool', 'user'],
    );
    assert.equal(requestMessages.length, SYNTHESIS_MESSAGES.length + 1);
  } finally {
    await closeServer(server);
  }
});

const PLAN_PREPARATION_SCHEMA: JsonObject = {
  type: 'object',
  properties: { summary: { type: 'string' } },
  required: ['summary'],
  additionalProperties: false,
};

async function synthesizeAgainstSse(overrides: {
  instruction: string;
  responseConstraint: PlannerResponseConstraint;
}): Promise<JsonObject> {
  const requestBodies: JsonObject[] = [];
  const server = await startSseServer(['{"summary":"ok"}'], requestBodies);
  try {
    const synthesizer = makeStreamingSynthesizer({
      tokenUsage: new TokenUsageTracker(undefined),
      baseUrl: getBaseUrl(server),
      progressEvents: [],
      loggerEvents: [],
    });
    await synthesizer.synthesize({ ...synthesisInput(), ...overrides });
  } finally {
    await closeServer(server);
  }
  assert.equal(requestBodies.length, 1);
  const [body] = requestBodies;
  assert.ok(body);
  return body;
}

test('synthesize with an answer format constrains the request to its JSON schema', async () => {
  const body = await synthesizeAgainstSse({
    instruction: buildTerminalSynthesisInstruction('max_turns'),
    responseConstraint: { responseSchema: PLAN_PREPARATION_SCHEMA, responseSchemaName: 'plan_preparation' },
  });
  assert.deepEqual(body.response_format, {
    type: 'json_schema',
    json_schema: { name: 'plan_preparation', strict: true, schema: PLAN_PREPARATION_SCHEMA },
  });
  assert.equal(body.tool_choice, 'none');
});

test('synthesize without an answer format sends no response_format', async () => {
  const body = await synthesizeAgainstSse({
    instruction: buildTerminalSynthesisInstruction('max_turns'),
    responseConstraint: { responseSchema: null },
  });
  assert.equal('response_format' in body, false);
  assert.equal(body.tool_choice, 'none');
});

test('a repair synthesis appends the repair instruction instead of the terminal one', async () => {
  const instruction = buildAnswerRepairInstruction(['summary: expected string, received undefined']);
  const body = await synthesizeAgainstSse({ instruction, responseConstraint: { responseSchema: null } });
  const requestMessages = asObjectArray(body.messages);
  assert.equal(requestMessages.length, SYNTHESIS_MESSAGES.length + 1);
  assert.deepEqual(requestMessages.at(-1), { role: 'user', content: instruction });
});

test('buildAnswerRepairInstruction lists each problem and asks for the corrected JSON answer', () => {
  assert.equal(
    buildAnswerRepairInstruction(['first problem', 'second problem']),
    [
      'Your final answer above could not be used:',
      '- first problem',
      '- second problem',
      'Reply with only the corrected answer as one JSON object in the required format, keeping its content.',
    ].join('\n'),
  );
});

test('synthesize retries provider errors and records terminal synthesis failure', async () => {
  const requestBodies: JsonObject[] = [];
  const server = await startErrorServer(500, 'server failed', requestBodies);
  try {
    const loggerEvents: Array<Record<string, JsonSerializable>> = [];
    const synthesizer = makeStreamingSynthesizer({
      tokenUsage: new TokenUsageTracker(undefined),
      baseUrl: getBaseUrl(server),
      progressEvents: [],
      loggerEvents,
    });
    await assert.rejects(
      synthesizer.synthesize({
        ...synthesisInput(),
      }),
      /Terminal synthesis produced no usable output after 3 attempts/u,
    );
    assert.equal(requestBodies.length, 3);
    assert.deepEqual(requestBodies[1], requestBodies[0]);
    assert.deepEqual(requestBodies[2], requestBodies[0]);
    assert.ok(loggerEvents.some((event) => event.kind === 'task_terminal_synthesis_retry'));
    assert.ok(loggerEvents.some((event) => event.kind === 'task_terminal_synthesis_failed'));
  } finally {
    await closeServer(server);
  }
});

test('a synthesis attempt rejected as empty still counts toward the run throughput fold', async () => {
  // The backend decoded tokens for the empty attempt too; the fold is per physical request.
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      sendChatCompletionSse(response, {
        choices: [{ message: { content: requests === 1 ? '' : 'synthesized answer' } }],
        usage: buildTabbyUsage({ promptTokens: 50, completionTokens: requests === 1 ? 5 : 40 }),
      });
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const tokenUsage = new TokenUsageTracker(undefined);
    const synthesizer = makeStreamingSynthesizer({
      tokenUsage,
      baseUrl: getBaseUrl(server),
      progressEvents: [],
      loggerEvents: [],
    });
    const result = await synthesizer.synthesize({ ...synthesisInput() });
    assert.equal(result.finalOutput, 'synthesized answer');
    assert.equal(requests, 2);
    const { throughput } = tokenUsage.snapshot();
    assert.equal(throughput.decode.requestCount, 2);
    assert.equal(throughput.decode.tokenCount, 45);
    assert.equal(throughput.decode.missingTabbyRequests, 0);
  } finally {
    await closeServer(server);
  }
});

test('terminal synthesis publishes its own usage frame', async () => {
  const tokenUsage = new TokenUsageTracker(undefined);
  const progressEvents: RepoSearchProgressEvent[] = [];
  const synthesizer = makeCollectingSynthesizer(tokenUsage, progressEvents);
  const input = synthesisInput();
  await synthesizer.synthesize({ ...input, mockResponses: [{ content: 'synthesized answer' }] });

  // Synthesis is its own turn; without a frame for it the span is measured and never published.
  const synthesisTurn = input.turnsUsed + 1;
  const usage = progressEvents.find((event) => event.kind === 'usage');
  assert.ok(usage, 'terminal synthesis must publish a usage frame');
  assert.equal(usage.kind, 'usage');
  assert.equal(usage.turn, synthesisTurn);
  assert.equal(usage.record.turn, synthesisTurn);
  assert.ok(usage.record.outputTokens > 0);
});

test('a terminal synthesis retry keeps the turn prompt at one request', async () => {
  const tokenUsage = new TokenUsageTracker(undefined);
  const progressEvents: RepoSearchProgressEvent[] = [];
  const synthesizer = makeCollectingSynthesizer(tokenUsage, progressEvents);
  await synthesizer.synthesize({ ...synthesisInput(), mockResponses: [{ content: '' }, { content: 'synthesized answer' }] });

  // Each attempt re-sends the same prompt; the turn's prompt is what one request carried.
  const usages = progressEvents.filter((event) => event.kind === 'usage');
  assert.equal(usages.length, 2);
  const [first, last] = usages;
  assert.ok(first?.kind === 'usage' && last?.kind === 'usage');
  assert.ok(first.record.promptTokens > 0);
  assert.equal(last.record.promptTokens, first.record.promptTokens);
});

test('synthesis on the run counter tokenizes only its instruction, logs the measured count and sizes against count plus drift', async () => {
  const lease = await acquireChildPortLease('engine-terminal-synthesizer');
  const launcher = new FakeTabbyLauncher({ port: lease.port, tokenizeCharsPerToken: 1 });
  launcher.launch({ command: 'fake-tabby', args: [], workingDirectory: '.', environment: {} });
  try {
    while (!launcher.serving) await new Promise((resolve) => setImmediate(resolve));
    const config = mockSiftConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: launcher.baseUrl }] } } });
    const promptTokenCounter = new PromptTokenCounter();
    const input = synthesisInput();
    const preflight = await preflightPlannerPromptBudget({
      config, messages: SYNTHESIS_MESSAGES, tools: input.executing.tools, thinking: SYNTHESIS_FLAGS, maxPromptTokens: 1_000_000, promptTokenCounter,
    });
    const encodesBefore = launcher.encodeRequests.length;
    const loggerEvents: Array<Record<string, JsonSerializable>> = [];
    const synthesizer = new TerminalSynthesizer({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, baseUrl: launcher.baseUrl, model: 'mock-model', timeoutMs: 1_000, config,
      useEstimatedTokensOnly: false, totalContextTokens: 32_000, streamFinishAsAnswer: false,
      logger: { path: 'memory', write(event): void { loggerEvents.push(event); } },
      progress: new ProgressReporter({ progressWriter: new SilentProgressWriter<RepoSearchProgressEvent>(), taskId: 't1', maxTurns: 45, taskStartedAt: Date.now() }),
      tokenUsage: new TokenUsageTracker(undefined), promptTokenCounter,
    });

    await synthesizer.synthesize({ ...input, mockResponses: [{ content: 'synthesized answer' }] });

    const instructionTail = `user\n\n${input.instruction}\n`;
    assert.deepEqual(launcher.encodeRequests[encodesBefore]?.body, { text: instructionTail, add_bos_token: false });
    const requested = loggerEvents.find((event) => event.kind === 'task_terminal_synthesis_requested');
    // The log reports the measured count; only the generation limit pads it by the drift.
    const measured = preflight.promptTokenCount + countFakeTokens(instructionTail, 1);
    assert.equal(requested?.promptTokenCount, measured);
    assert.equal(requested?.maxOutputTokens, resolveFinalGenerationTokenLimit({ totalContextTokens: 32_000, promptTokenCount: measured + CHAT_MESSAGE_DRIFT_TOKENS }));
  } finally {
    await launcher.stopAll();
    await lease.release();
  }
});
