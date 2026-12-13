import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { z } from 'zod';

import {
  COMPACTION_SUMMARY_MARKER,
  CONTINUE_WORK_MESSAGE,
  TranscriptCompactor,
  type CompactionOutcome,
} from '../src/repo-search/engine/transcript-compactor.ts';
import { TaskResultSchema } from '../src/repo-search/engine/task-loop-support.ts';
import { TokenUsageTracker } from '../src/repo-search/engine/token-usage.ts';
import { COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, COMPACTION_WINDOW_MARGIN_TOKENS, TurnBudget } from '../src/repo-search/engine/turn-budget.ts';
import { isJsonObject, type JsonSerializable } from '../src/lib/json-types.ts';
import type { JsonLogger } from '../src/repo-search/types.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import {
  captureExecutingPlannerRequest,
  compactionHistorySharesExecutingPrefix,
  resolveRepoSearchPlannerToolDefinitions,
  serializeProtocolMessages,
} from '../src/repo-search/planner-protocol.ts';
import { findPlannerContextViolation, type ChatMessage } from '../src/repo-search/planner-chat-message.ts';
import { buildMockScorecard, TEST_THROUGHPUT_AUDIT_OPERATION, withTestEnvAndServer, type Dict } from './_test-helpers.ts';
import { asRuntimeSiftConfig, mockOfflineSiftConfig } from './helpers/mock-config.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { getAddressInfo } from './helpers/dashboard-http.ts';
import { buildTabbyUsage, errorFrame, sendChatCompletionSse } from './helpers/streaming-client.ts';
import type { MockPlannerResponseInput } from '../src/planner-protocol/mock-response.ts';
import { toProtocolTools } from '../src/providers/inference.ts';
import { PROMPT_COMPACTION_RESERVE_TOKENS } from '../src/lib/context-token-budget.ts';
import { PromptTokenCounter } from '../src/providers/prompt-token-counter.ts';
import { CHAT_MESSAGE_DRIFT_TOKENS } from '../src/providers/chat-prompt-tokens.ts';
import { preflightPlannerPromptBudget } from '../src/repo-search/prompt-budget.ts';
import { buildCompactionSummaryInstruction } from '../src/repo-search/prompts.ts';
import { getConfiguredEngineBaseUrl } from '../src/config/index.ts';
import { renderFakeChatTemplate } from './helpers/in-process-tabby.ts';

const PLANNER_TOOLS = toProtocolTools(resolveRepoSearchPlannerToolDefinitions(['read']));
const NEW_EPOCH = {
  kind: 'new_epoch',
  flags: { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false },
  tools: PLANNER_TOOLS,
} as const;

const SummaryRequestSchema = z.object({
  messages: z.array(z.object({
    role: z.string(),
    content: z.string(),
  }).passthrough()),
  tools: z.array(z.object({
    type: z.string(),
    function: z.object({ name: z.string() }).passthrough(),
  }).passthrough()),
  tool_choice: z.string(),
  max_tokens: z.number().int().positive(),
}).passthrough();

const OverflowFailEventSchema = z.object({
  kind: z.literal('turn_compaction_prompt_overflow_fail'),
  promptTokenCount: z.number().int(),
  remainingTokens: z.number().int(),
  totalContextTokens: z.number().int(),
}).passthrough();

const RequestTrimmedEventSchema = z.object({
  kind: z.literal('turn_compaction_request_trimmed'),
  turn: z.number().int().nullable(),
  beforePromptTokenCount: z.number().int(),
  afterPromptTokenCount: z.number().int(),
  elidedToolOutputCount: z.number().int(),
}).passthrough();

// A summary request's shrunk tool output: the message stays, only its content is replaced.
const ELIDED_TOOL_OUTPUT = /^\[tool output omitted from the summary request: \d+ characters\]$/u;

function makeCompactor(
  mockResponses: MockPlannerResponseInput[] | undefined,
  totalContextTokens = 32_000,
  logger: JsonLogger | null = null,
): TranscriptCompactor {
  const config = mockOfflineSiftConfig();
  const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 });
  return new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl: DEAD_BASE_URL,
    model: 'mock-model',
    timeoutMs: 5_000,
    totalContextTokens,
    compactionReserveTokens: budget.compactionReserveTokens,
    useEstimatedTokensOnly: Array.isArray(mockResponses),
    mockResponses,
    tokenUsage: new TokenUsageTracker(config, true),
    logger,
    abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });
}

function transcript(): ChatMessage[] {
  return [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'original question' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'git', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'src/a.ts:12: hit' },
    { role: 'user', content: 'latest user intent' },
  ];
}

// A compaction means the work was not done, so the summary is followed by an instruction to continue, not a stale nudge.
test('continue_work rebuilds the transcript as system, summary, and an instruction to continue', async () => {
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }]);

  const outcome = await compactor.compact({ taskId: 't1', turn: 4, messages: transcript(), mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.deepEqual(outcome.messages.map((message) => message.role), ['system', 'assistant', 'user']);
  assert.equal(outcome.messages[0].content, 'SYSTEM PROMPT');
  assert.equal(outcome.messages[1].content, `${COMPACTION_SUMMARY_MARKER}\nSUMMARY BODY`);
  assert.equal(outcome.messages[2].content, CONTINUE_WORK_MESSAGE);
  assert.equal(CONTINUE_WORK_MESSAGE, 'Continue the work.');
  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  assert.equal(outcome.droppedMessageCount, 4, 'every body message is summarized away, the latest user message included');
  assert.equal(outcome.summaryTokenCount > 0, true);
  assert.equal(outcome.nextMockResponseIndex, 1);
});

test('orchestrator compaction uses the host digest, retains the original task, and does not call the summarizer', async () => {
  const outcome = await makeCompactor([{ content: 'MUST NOT BE USED' }]).compact({
    taskId: 'orchestrator',
    turn: 4,
    messages: transcript(),
    mockResponseIndex: 0,
    retention: { kind: 'orchestrator', digest: 'RUN DIGEST\nReports waiting: worker report\nApprovals waiting: human approval' },
    cacheOrigin: NEW_EPOCH,
  });

  assert.deepEqual(outcome.messages.map((message) => message.role), ['system', 'assistant', 'user']);
  assert.equal(outcome.messages[2]?.content, 'original question');
  assert.match(outcome.summaryText, /worker report/u);
  assert.match(outcome.summaryText, /human approval/u);
  assert.equal(outcome.nextMockResponseIndex, 0);
  assert.equal(outcome.summaryGenerationTokenBudget, 0);
  assert.equal(outcome.summaryReasoningTokenBudget, 0);
  assert.equal(outcome.summaryOutputTokenBudget, 0);
  assert.equal(outcome.summarizerElapsedMs, 0);
});

test('compact fails as planner_compaction_failed when the summarizer never answers', async () => {
  const compactor = makeCompactor([]);

  await assert.rejects(
    compactor.compact({ taskId: 't1', turn: 4, messages: transcript(), mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH }),
    /planner_compaction_failed/u,
  );
});

test('compact retries the summarizer once before failing', async () => {
  const compactor = makeCompactor([{ content: '' }, { content: 'RECOVERED SUMMARY' }]);

  const outcome = await compactor.compact({ taskId: 't1', turn: 4, messages: transcript(), mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.equal(outcome.summaryText, 'RECOVERED SUMMARY');
  assert.equal(outcome.nextMockResponseIndex, 2);
});

test('chat compaction summarizes completed history and retains the entire in-flight turn', async () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'trigger question' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'fresh tool result' },
  ];

  const outcome = await makeCompactor([{ content: 'SUMMARY' }]).compact({
    taskId: 'chat-1',
    turn: 2,
    messages,
    mockResponseIndex: 0,
    retention: { kind: 'current_chat_turn', startIndex: 3 },
    cacheOrigin: NEW_EPOCH,
  });

  assert.deepEqual(outcome.messages.slice(2), messages.slice(3));
  assert.equal(outcome.currentTurnStartIndex, 2);
});

test('chat compaction sends only completed history to the real summary request', async () => {
  const capturedRequests: Array<z.infer<typeof SummaryRequestSchema>> = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      capturedRequests.push(SummaryRequestSchema.parse(parseJsonValueText(body)));
      sendChatCompletionSse(response, { choices: [{ message: { content: 'SUMMARY' } }] });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve());
  });
  const address = getAddressInfo(server);
  const config = mockOfflineSiftConfig();
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'trigger question' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'fresh tool result' },
  ];
  try {
    const compactor = new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: 'mock-model',
      timeoutMs: 5_000,
      totalContextTokens: 32_000,
      compactionReserveTokens: new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }).compactionReserveTokens,
      useEstimatedTokensOnly: true,
      mockResponses: undefined,
      tokenUsage: new TokenUsageTracker(config, true),
      logger: null,
      abortSignal: undefined,
      promptTokenCounter: new PromptTokenCounter(),
    });

    await compactor.compact({
      taskId: 'chat-1',
      turn: 2,
      messages,
      mockResponseIndex: 0,
      retention: { kind: 'current_chat_turn', startIndex: 3 },
      cacheOrigin: NEW_EPOCH,
    });

    const captured = capturedRequests[0];
    assert.ok(captured);
    assert.deepEqual(captured.messages.slice(0, -1), [
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
    ]);
    const instruction = captured.messages.at(-1);
    assert.ok(instruction);
    assert.equal(instruction.role, 'user');
    assert.match(instruction.content, /You are compacting a long working conversation/u);
    assert.equal(captured.messages.some((message) => message.content === 'trigger question'), false);
    assert.equal(captured.messages.some((message) => message.content === 'fresh tool result'), false);
    assert.deepEqual(captured.tools, PLANNER_TOOLS);
    assert.equal(captured.tool_choice, 'none');
    assert.equal(captured.max_tokens, 15_000);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test('a summary attempt rejected as empty still counts toward the run throughput fold', async () => {
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      sendChatCompletionSse(response, {
        choices: [{ message: { content: requests === 1 ? '' : 'SUMMARY' } }],
        usage: buildTabbyUsage({ promptTokens: 80, completionTokens: requests === 1 ? 3 : 27 }),
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve());
  });
  const address = getAddressInfo(server);
  const config = mockOfflineSiftConfig();
  const tokenUsage = new TokenUsageTracker(config, true);
  try {
    const compactor = new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: 'mock-model',
      timeoutMs: 5_000,
      totalContextTokens: 32_000,
      compactionReserveTokens: new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }).compactionReserveTokens,
      useEstimatedTokensOnly: true,
      mockResponses: undefined,
      tokenUsage,
      logger: null,
      abortSignal: undefined,
      promptTokenCounter: new PromptTokenCounter(),
    });
    const result = await compactor.compact({
      taskId: 't1',
      turn: 2,
      messages: transcript(),
      mockResponseIndex: 0,
      retention: { kind: 'continue_work' },
      cacheOrigin: NEW_EPOCH,
    });
    assert.equal(result.summaryText, 'SUMMARY');
    assert.equal(requests, 2);
    // Both physical requests decoded tokens on the backend, so both belong to the run fold.
    const { throughput } = tokenUsage.snapshot();
    assert.equal(throughput.decode.requestCount, 2);
    assert.equal(throughput.decode.tokenCount, 30);
    assert.equal(throughput.decode.missingTabbyRequests, 0);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test('manual compaction retains no live message outside its summary', async () => {
  const outcome = await makeCompactor([{ content: 'SUMMARY' }]).compact({
    taskId: 'chat-1',
    turn: null,
    messages: transcript(),
    mockResponseIndex: 0,
    retention: { kind: 'none' },
    cacheOrigin: NEW_EPOCH,
  });

  assert.deepEqual(outcome.messages.map((message) => message.role), ['system', 'assistant']);
  assert.equal(outcome.currentTurnStartIndex, null);
});

test('an invalid chat turn boundary fails loudly', async () => {
  await assert.rejects(
    makeCompactor([{ content: 'SUMMARY' }]).compact({
      taskId: 'chat-1',
      turn: 1,
      messages: transcript(),
      mockResponseIndex: 0,
      retention: { kind: 'current_chat_turn', startIndex: 99 },
      cacheOrigin: NEW_EPOCH,
    }),
    /invalid compaction retention boundary/u,
  );
});

test('the summary budget excludes the retained triggering turn', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const trigger = { role: 'user' as const, content: 'Q'.repeat(40_000) };
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'assistant', content: 'small completed history' },
    trigger,
  ];

  // The retained 10,000-token trigger would overfill the 12,000-token window if it leaked into the summary fit.

  const outcome = await makeCompactor([{ content: 'SUMMARY' }], 12_000, { path: 'memory', write: (event) => { logged.push(event); } }).compact({
    taskId: 'chat-1',
    turn: 1,
    messages,
    mockResponseIndex: 0,
    retention: { kind: 'current_chat_turn', startIndex: 2 },
    cacheOrigin: NEW_EPOCH,
  });

  assert.equal(outcome.summaryText, 'SUMMARY');
  assert.equal(outcome.messages.at(-1), trigger);
  // The fit saw only the completed history, so the request needed no trim.
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_request_trimmed'), false);
});

// The hopeless case: no prompt fits this window, so every tool output is shrunk first and the run still fails loudly.
test('compact fails loudly when the system prompt alone cannot leave the summary minimum', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const totalContextTokens = 1_500;
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens, { path: 'memory', write: (event) => { logged.push(event); } });
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'Q'.repeat(40_000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(4_000) },
  ];

  await assert.rejects(
    compactor.compact({ taskId: 't1', turn: 1, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH }),
    /planner_compaction_prompt_overflow prompt_tokens=\d+/u,
  );
  // 1,500 - 1,280 - 512 is negative: no prompt of any size can leave the summary minimum.
  assert.equal(totalContextTokens - COMPACTION_WINDOW_MARGIN_TOKENS - COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS < 0, true);
  const trim = RequestTrimmedEventSchema.parse(logged.find((event) => event.kind === 'turn_compaction_request_trimmed'));
  assert.equal(trim.elidedToolOutputCount, 1);
  const overflow = OverflowFailEventSchema.parse(
    logged.find((event) => event.kind === 'turn_compaction_prompt_overflow_fail'),
  );
  assert.equal(overflow.promptTokenCount, trim.afterPromptTokenCount);
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
});

type CapturedSummaryRequest = z.infer<typeof SummaryRequestSchema>;

/** A compactor whose summary requests reach a local server that records them and answers SUMMARY BODY. */
async function startCapturingCompactor(totalContextTokens: number, logged: Array<Record<string, JsonSerializable>>): Promise<{
  compactor: TranscriptCompactor;
  capturedRequests: CapturedSummaryRequest[];
  server: http.Server;
}> {
  const capturedRequests: CapturedSummaryRequest[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      capturedRequests.push(SummaryRequestSchema.parse(parseJsonValueText(body)));
      sendChatCompletionSse(response, { choices: [{ message: { content: 'SUMMARY BODY' } }] });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve());
  });
  const config = mockOfflineSiftConfig();
  const compactor = new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl: `http://127.0.0.1:${getAddressInfo(server).port}`,
    model: 'mock-model',
    timeoutMs: 5_000,
    totalContextTokens,
    compactionReserveTokens: new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 }).compactionReserveTokens,
    useEstimatedTokensOnly: true,
    mockResponses: undefined,
    tokenUsage: new TokenUsageTracker(config, true),
    logger: { path: 'memory', write: (event) => { logged.push(event); } },
    abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });
  return { compactor, capturedRequests, server };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

// The summary is the run's only memory, so a near-window request keeps every message and shrinks the oldest tool output.
test('a near-window summary request keeps the earlier summary, the task and every decision, shrinking only old tool outputs', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const { compactor, capturedRequests, server } = await startCapturingCompactor(32_000, logged);
  try {
    // 4 characters per token: about 31k tokens leave less than the page margin plus the summary minimum of the 32k window.
    const recentOutput = 'B'.repeat(4_000 * 4);
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM PROMPT' },
      { role: 'assistant', content: `${COMPACTION_SUMMARY_MARKER}\nEARLIER SUMMARY` },
      { role: 'user', content: 'TASK: add notes.txt' },
      { role: 'assistant', content: 'DECISION ONE', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(27_000 * 4) },
      { role: 'assistant', content: 'DECISION TWO', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{"path":"b.ts"}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: recentOutput },
      { role: 'user', content: 'Need one corroborating read before finishing.' },
    ];

    const outcome = await compactor.compact({ taskId: 't1', turn: 93, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

    assert.equal(outcome.summaryText, 'SUMMARY BODY');
    const captured = capturedRequests[0];
    assert.ok(captured);
    // Every message reaches the summarizer, in order, followed by the summary instruction.
    assert.deepEqual(captured.messages.map((message) => message.role),
      ['system', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'tool', 'user', 'user']);
    assert.deepEqual(captured.messages.slice(0, 4).map((message) => message.content),
      ['SYSTEM PROMPT', `${COMPACTION_SUMMARY_MARKER}\nEARLIER SUMMARY`, 'TASK: add notes.txt', 'DECISION ONE']);
    assert.equal(captured.messages[5]?.content, 'DECISION TWO');
    assert.equal(captured.messages[7]?.content, 'Need one corroborating read before finishing.');
    assert.equal(JSON.stringify(captured.messages[3]).includes('"c1"'), true, 'the oldest tool call keeps its call');
    // Only the oldest tool output is shrunk; the recent one reaches the summarizer verbatim.
    assert.match(captured.messages[4]?.content ?? '', ELIDED_TOOL_OUTPUT);
    assert.equal(captured.messages[6]?.content, recentOutput);

    const trim = RequestTrimmedEventSchema.parse(logged.find((event) => event.kind === 'turn_compaction_request_trimmed'));
    assert.equal(trim.turn, 93);
    assert.equal(trim.elidedToolOutputCount, 1);
    assert.equal(trim.beforePromptTokenCount > trim.afterPromptTokenCount, true);
    assert.equal(trim.afterPromptTokenCount <= 32_000 - COMPACTION_WINDOW_MARGIN_TOKENS - COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
    assert.equal(logged.some((event) => event.kind === 'turn_compaction_prompt_overflow_fail'), false);
    assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
  } finally {
    await closeServer(server);
  }
});

test('a window below the reservation plus summary minimum fails loudly with an image in its history', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const config = mockOfflineSiftConfig();
  const compactor = new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl: DEAD_BASE_URL,
    model: 'mock-model',
    timeoutMs: 5_000,
    totalContextTokens: 2_500,
    compactionReserveTokens: new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 2_500, maxTurns: 45 }).compactionReserveTokens,
    useEstimatedTokensOnly: true,
    mockResponses: [{ content: 'SUMMARY BODY' }],
    tokenUsage: new TokenUsageTracker(config, true),
    logger: { path: 'memory', write: (event) => { logged.push(event); } },
    abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'small completed history' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
    { role: 'assistant', content: 'completed answer' },
  ];

  await assert.rejects(
    compactor.compact({
      taskId: 't1',
      turn: 1,
      messages,
      mockResponseIndex: 0,
      retention: { kind: 'none' },
      cacheOrigin: NEW_EPOCH,
    }),
    /planner_compaction_prompt_overflow prompt_tokens=\d+/u,
  );
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_prompt_overflow_fail'), true);
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
});

test('a caller with no turn is reported as such instead of borrowing turn zero', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const config = mockOfflineSiftConfig();
  const compactor = new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl: DEAD_BASE_URL,
    model: 'mock-model',
    timeoutMs: 5_000,
    totalContextTokens: 32_000,
    compactionReserveTokens: new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }).compactionReserveTokens,
    useEstimatedTokensOnly: true,
    mockResponses: [{ content: '' }, { content: 'RECOVERED SUMMARY' }],
    tokenUsage: new TokenUsageTracker(config, true),
    logger: { path: 'memory', write: (event) => { logged.push(event); } },
    abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });

  const outcome = await compactor.compact({
    taskId: 'session-x',
    turn: null,
    messages: transcript(),
    mockResponseIndex: 0,
    retention: { kind: 'none' },
    cacheOrigin: NEW_EPOCH,
  });

  assert.equal(outcome.summaryText, 'RECOVERED SUMMARY');
  const retry = logged.find((event) => event.kind === 'turn_compaction_summary_retry');
  assert.ok(retry);
  assert.equal(retry.turn, null);
  assert.equal(retry.taskId, 'session-x');
});

test('an overflow reported by a turnless caller names no turn', async () => {
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], 1_500);
  const oversized: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'Q'.repeat(40_000) },
  ];

  await assert.rejects(
    compactor.compact({ taskId: 'session-x', turn: null, messages: oversized, mockResponseIndex: 0, retention: { kind: 'none' }, cacheOrigin: NEW_EPOCH }),
    /planner_compaction_prompt_overflow .*turn=none/u,
  );
});

test('continue_work compacts a transcript that holds no user message', async () => {
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }]);
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: 'assistant only' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 2, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.deepEqual(outcome.messages.map((message) => message.content),
    ['SYSTEM PROMPT', `${COMPACTION_SUMMARY_MARKER}\nSUMMARY BODY`, CONTINUE_WORK_MESSAGE]);
  assert.equal(outcome.droppedMessageCount, 1);
});

// The reserve clamps on small windows; the summary generation budget has to clamp with it,
// or compaction becomes impossible exactly where the window is tightest. A transcript at
// the shared prompt limit is the ordinary compaction trigger, so it must always fit.
for (const totalContextTokens of [150_000, 32_000]) {
  test(`a transcript at the prompt limit of a ${totalContextTokens}-token window compacts inside the reserve`, async () => {
    const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 });
    const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens);
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM PROMPT' },
      // 4 characters per token is the estimate mock mode counts with.
      { role: 'assistant', content: 'H'.repeat(budget.maxPromptTokens * 4) },
      { role: 'user', content: 'latest user intent' },
    ];

    const outcome = await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

    assert.equal(outcome.summaryText, 'SUMMARY BODY');
    assert.equal(outcome.summaryGenerationTokenBudget <= budget.compactionReserveTokens, true);
    assert.equal(
      outcome.summaryGenerationTokenBudget,
      outcome.summaryReasoningTokenBudget + outcome.summaryOutputTokenBudget,
    );
    assert.equal(outcome.summaryOutputTokenBudget >= COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
  });
}

// A small window with a few hundred tokens of history still leaves the summary its minimum output.
test('a small-window compaction reaches the summarizer with the minimum output budget', async () => {
  const totalContextTokens = 10_000;
  const logged: Array<Record<string, JsonSerializable>> = [];
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens, { path: 'memory', write: (event) => { logged.push(event); } });
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: `completed answer ${'x'.repeat(400)}` },
    { role: 'user', content: 'latest user intent' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 1, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  assert.equal(outcome.summaryOutputTokenBudget >= COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_prompt_overflow_fail'), false);
});

// The ordinary compaction trigger on a small window: a transcript at the prompt limit must compact.
test('a small window compacts a prompt-limit transcript instead of failing', async () => {
  const totalContextTokens = 9_000;
  const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 });
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens);
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    // 4 characters per token is the estimate mock mode counts with.
    { role: 'assistant', content: 'H'.repeat(budget.maxPromptTokens * 4) },
    { role: 'user', content: 'latest user intent' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  assert.equal(outcome.summaryOutputTokenBudget >= COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
});

// Between the prompt limit and the physical window the generation budget is whatever the
// window actually leaves: below the reserve ceiling, above the summary minimum.
test('a transcript near the physical window clamps the generation budget below the reserve', async () => {
  const totalContextTokens = 32_000;
  const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 });
  const logged: Array<Record<string, JsonSerializable>> = [];
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens, { path: 'memory', write: (event) => { logged.push(event); } });
  // 4 characters per token: leaves roughly 12,000 tokens of the 32,000-token window, above the margin and the minimum.
  const transcriptTokens = totalContextTokens - 12_000;
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: 'H'.repeat(transcriptTokens * 4) },
    { role: 'user', content: 'latest user intent' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  assert.equal(outcome.summaryGenerationTokenBudget < budget.compactionReserveTokens, true);
  assert.equal(outcome.summaryOutputTokenBudget >= COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
  assert.equal(
    outcome.summaryGenerationTokenBudget,
    outcome.summaryReasoningTokenBudget + outcome.summaryOutputTokenBudget,
  );
  // The request fits under the reservation, so the trim must not fire.
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_request_trimmed'), false);
});

test('TaskResultSchema requires compactionSummary so a missed producer fails loudly', () => {
  const task = buildMockScorecard('done').tasks[0];
  assert.equal(TaskResultSchema.safeParse(task).success, true);

  const { compactionSummary, ...withoutCompactionSummary } = task;
  assert.equal(typeof compactionSummary, 'string');
  assert.equal(TaskResultSchema.safeParse(withoutCompactionSummary).success, false);
});

test('a compaction that retains the in-flight turn leaves a protocol-valid transcript', async () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'trigger question' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'grep', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'first result' },
    { role: 'tool', tool_call_id: 'c2', content: '' },
  ];

  const outcome = await makeCompactor([{ content: 'SUMMARY' }]).compact({
    taskId: 'chat-1',
    turn: 2,
    messages,
    mockResponseIndex: 0,
    retention: { kind: 'current_chat_turn', startIndex: 3 },
    cacheOrigin: NEW_EPOCH,
  });

  assert.equal(findPlannerContextViolation(outcome.messages), null);
  // The empty result of a silent command survives compaction exactly as it was.
  assert.equal(outcome.messages.at(-1)?.content, '');
});

test('a retention boundary inside a tool batch fails instead of orphaning its answers', async () => {
  // The engine inserts a read image directly after its own tool result, so a user message can sit
  // between the calls of one batch. Retaining from there would keep an answer to a dropped call.
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'trigger question' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'grep', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'image a' },
    { role: 'user', content: 'image a', imagePathKey: 'a.png' },
    { role: 'tool', tool_call_id: 'c2', content: 'hits' },
  ];

  await assert.rejects(
    makeCompactor([{ content: 'SUMMARY' }]).compact({
      taskId: 'chat-1',
      turn: 2,
      messages,
      mockResponseIndex: 0,
      retention: { kind: 'current_chat_turn', startIndex: 4 },
      cacheOrigin: NEW_EPOCH,
    }),
    /retention would leave an invalid transcript/u,
  );
});

const THINKING_FLAGS = { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true };

// Real case (run e85529c8): one 20k-thinking turn left 4.3k of the window, and the summary could not fit.
test('a history whose kept reasoning overfills the window is summarized without its reasoning', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const config = mockOfflineSiftConfig();
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    // 4 characters per token: 6k tokens of content and 20k tokens of kept reasoning.
    { role: 'assistant', content: 'H'.repeat(6_000 * 4), reasoning_content: 'R'.repeat(20_000 * 4) },
    { role: 'user', content: 'latest user intent' },
  ];
  const compactor = new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, config, baseUrl: DEAD_BASE_URL, model: 'mock-model', timeoutMs: 5_000,
    totalContextTokens: 32_000, compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, useEstimatedTokensOnly: true,
    mockResponses: [{ content: 'SUMMARY BODY' }], tokenUsage: new TokenUsageTracker(config, true),
    logger: { path: 'memory', write(event: Record<string, JsonSerializable>) { logged.push(event); } }, abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });
  // The planner's cache prefix holds the reasoning, so the stripped request must not claim that prefix.
  const executing = captureExecutingPlannerRequest(serializeProtocolMessages(messages, true), THINKING_FLAGS, PLANNER_TOOLS, 0);

  const outcome = await compactor.compact({ taskId: 't1', turn: 93, messages, mockResponseIndex: 0,
    retention: { kind: 'continue_work' }, cacheOrigin: { kind: 'planner', executing } });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  assert.equal(outcome.summaryOutputTokenBudget, Math.floor(PROMPT_COMPACTION_RESERVE_TOKENS / 3));
  assert.equal(outcome.summaryGenerationTokenBudget, PROMPT_COMPACTION_RESERVE_TOKENS);
  assert.deepEqual(logged.filter((event) => event.kind === 'turn_compaction_reasoning_dropped').map((event) => event.turn), [93]);
});

// The guard's decision is a pure prefix comparison over the serialized messages; the compactor
// asks it before claiming the captured origin, and the branch derive still throws for what it
// does not share.
test('compactionHistorySharesExecutingPrefix compares the serialized prefixes only', () => {
  const flags = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };
  const systemMessage: ChatMessage = { role: 'system', content: 'SYSTEM PROMPT' };
  const userMessage: ChatMessage = { role: 'user', content: 'CRASH_PRIOR_17' };
  const toolCallMessage: ChatMessage = { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] };
  const toolResultMessage: ChatMessage = { role: 'tool', tool_call_id: 'c1', content: 'CRASH_TOOL_FULL_OUTPUT' };
  const executing = captureExecutingPlannerRequest(
    serializeProtocolMessages([systemMessage, userMessage, toolCallMessage, toolResultMessage], false),
    flags, PLANNER_TOOLS, 0);

  // A history that extends the captured prefix shares it.
  assert.equal(compactionHistorySharesExecutingPrefix(
    executing,
    serializeProtocolMessages([systemMessage, userMessage, toolCallMessage], false)), true);
  // The crash-recovery shape: the rebuilt history lost the user message, so message 1 diverged.
  assert.equal(compactionHistorySharesExecutingPrefix(
    executing,
    serializeProtocolMessages([systemMessage, toolCallMessage, toolResultMessage], false)), false);
  // A disjoint non-empty history shares nothing with its executing prefix.
  const otherExecuting = captureExecutingPlannerRequest(
    serializeProtocolMessages([{ role: 'system', content: 'OTHER SYSTEM PROMPT' }], false),
    flags, PLANNER_TOOLS, 0);
  assert.equal(compactionHistorySharesExecutingPrefix(otherExecuting, serializeProtocolMessages([systemMessage], false)), false);
  // Empty against empty shares the prefix.
  assert.equal(compactionHistorySharesExecutingPrefix(captureExecutingPlannerRequest([], flags, PLANNER_TOOLS, 0), []), true);
});

// The crash-recovery shape: the rebuilt transcript is what the persisted state says it was —
// here the user message is gone, so the summary history [system, assistant(tool_call),
// tool(result)] diverges from the captured executing prefix [system, user, ...]. Claiming
// that origin would trip the branch guard, so the compactor starts a new epoch instead and
// the summarizer still runs.
test('a diverging planner-origin summary history compacts from a new epoch', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const config = mockOfflineSiftConfig();
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'CRASH_TOOL_FULL_OUTPUT' },
    { role: 'user', content: 'latest user intent' },
  ];
  const executingPrefix: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'CRASH_PRIOR_17' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'CRASH_TOOL_FULL_OUTPUT' },
  ];
  const flags = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };
  const compactor = new TranscriptCompactor({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, config, baseUrl: DEAD_BASE_URL, model: 'mock-model', timeoutMs: 5_000,
    totalContextTokens: 32_000, compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, useEstimatedTokensOnly: true,
    mockResponses: [{ content: 'SUMMARY BODY' }], tokenUsage: new TokenUsageTracker(config, true),
    logger: { path: 'memory', write(event: Record<string, JsonSerializable>) { logged.push(event); } }, abortSignal: undefined,
    promptTokenCounter: new PromptTokenCounter(),
  });
  const executing = captureExecutingPlannerRequest(serializeProtocolMessages(executingPrefix, false), flags, PLANNER_TOOLS, 0);

  const outcome = await compactor.compact({ taskId: 't1', turn: 1, messages, mockResponseIndex: 0,
    retention: { kind: 'continue_work' }, cacheOrigin: { kind: 'planner', executing } });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  // The branch guard never fired, so the summarizer answered on the first attempt.
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
});

test('the summary budget leaves the page margin below the physical window', async () => {
  const totalContextTokens = 32_000;
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens);
  // 4 characters per token: the 20,000-token transcript leaves 12,000 of the window before the margin.
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: 'H'.repeat((totalContextTokens - 12_000) * 4) },
    { role: 'user', content: 'latest user intent' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  assert.equal(outcome.summaryGenerationTokenBudget <= 12_000 - COMPACTION_WINDOW_MARGIN_TOKENS, true);
});

const INSTRUCTION_TAIL = `user\n\n${buildCompactionSummaryInstruction()}\n`;

const EncodedMessagesSchema = z.array(z.object({ role: z.string(), content: z.string().nullable().optional() }).passthrough());

// One token per character of the fake template, so an exact count stays within the drift of the plain-text count.
function bodyTokenCount(content: string, parsed: Dict): number {
  if (!Array.isArray(parsed.text)) return content.length;
  const tools = isJsonObject(parsed.chat_template_kwargs) ? parsed.chat_template_kwargs.tools : undefined;
  return renderFakeChatTemplate(EncodedMessagesSchema.parse(parsed.text), tools).length;
}

type RunCounterCompaction = { bodies: Dict[]; encodesBefore: number; totalContextTokens: number; outcome: CompactionOutcome };

/** Preflights the run's turn on one counter, then compacts it on the same counter in a window sized from that count. */
async function compactOnRunCounter(windowAfterCount: (countedTokens: number) => number): Promise<RunCounterCompaction> {
  const bodies: Dict[] = [];
  const results: RunCounterCompaction[] = [];
  await withTestEnvAndServer(async ({ stub }) => {
    const config = asRuntimeSiftConfig(stub.state.config);
    const promptTokenCounter = new PromptTokenCounter();
    const preflight = await preflightPlannerPromptBudget({
      config, messages: transcript().slice(0, 4), tools: PLANNER_TOOLS, thinking: NEW_EPOCH.flags,
      maxPromptTokens: 1_000_000, promptTokenCounter,
    });
    const encodesBefore = bodies.length;
    const totalContextTokens = windowAfterCount(preflight.promptTokenCount + INSTRUCTION_TAIL.length);
    const compactor = new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, config, baseUrl: getConfiguredEngineBaseUrl(config), model: 'mock-model',
      timeoutMs: 5_000, totalContextTokens, compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, useEstimatedTokensOnly: false,
      mockResponses: [{ content: 'SUMMARY BODY' }], tokenUsage: new TokenUsageTracker(config, true), logger: null,
      abortSignal: undefined, promptTokenCounter,
    });
    const outcome = await compactor.compact({
      taskId: 't1', turn: 4, messages: transcript().slice(0, 4), mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH,
    });
    results.push({ bodies, encodesBefore, totalContextTokens, outcome });
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return bodyTokenCount(content, parsed);
    },
  });
  const [result] = results;
  if (!result) throw new Error('The compaction never ran.');
  return result;
}

test('the first summary fit reuses the run count, tokenizes only the instruction and fits against count plus drift', async () => {
  // The drifted count and the page margin leave exactly 10,000 tokens, under the 15,000 reserve.
  const { bodies, encodesBefore, outcome } = await compactOnRunCounter(
    (countedTokens) => countedTokens + CHAT_MESSAGE_DRIFT_TOKENS + COMPACTION_WINDOW_MARGIN_TOKENS + 10_000,
  );

  assert.deepEqual(bodies[encodesBefore], { text: INSTRUCTION_TAIL, add_bos_token: false });
  assert.equal(outcome.summaryGenerationTokenBudget, 10_000);
});

test('a drifting summary count that could cross the summary minimum is recounted exactly', async () => {
  // The drifted count lands exactly on the line below which the summary minimum no longer fits.
  const { bodies, encodesBefore, totalContextTokens, outcome } = await compactOnRunCounter(
    (countedTokens) => countedTokens + CHAT_MESSAGE_DRIFT_TOKENS + COMPACTION_WINDOW_MARGIN_TOKENS + COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS,
  );

  assert.deepEqual(bodies[encodesBefore], { text: INSTRUCTION_TAIL, add_bos_token: false });
  const recount = bodies[encodesBefore + 1];
  assert.ok(recount && Array.isArray(recount.text));
  assert.deepEqual(recount.text.map((message) => (isJsonObject(message) ? message.role : null)), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(outcome.summaryGenerationTokenBudget, totalContextTokens - bodyTokenCount('', recount) - COMPACTION_WINDOW_MARGIN_TOKENS);
  assert.equal(outcome.summaryOutputTokenBudget >= COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
});

function readTurn(id: string, output: string): ChatMessage[] {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: output },
  ];
}

const ELISION_OUTPUT_LENGTH = 360;
const ELISION_SAVING = ELISION_OUTPUT_LENGTH - `[tool output omitted from the summary request: ${String(ELISION_OUTPUT_LENGTH)} characters]`.length;

/** Compacts four read outputs in a window `shortBy` tokens short of the summary minimum. */
async function elideOnStub(shortBy: number): Promise<{ recounts: Dict[]; toolContents: string[]; elidedToolOutputCount: number }> {
  const outputLength = ELISION_OUTPUT_LENGTH;
  const instruction = buildCompactionSummaryInstruction();
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'user', content: 'original question' },
    ...readTurn('c1', 'A'.repeat(outputLength)),
    ...readTurn('c2', 'B'.repeat(outputLength)),
    ...readTurn('c3', 'C'.repeat(outputLength)),
    ...readTurn('c4', 'D'.repeat(outputLength)),
  ];
  const bodies: Dict[] = [];
  const logged: Array<Record<string, JsonSerializable>> = [];
  let initialFitIndex = -1;
  await withTestEnvAndServer(async ({ stub }) => {
    const config = asRuntimeSiftConfig(stub.state.config);
    const exact = await preflightPlannerPromptBudget({
      config, messages: [...messages, { role: 'user', content: instruction }], tools: PLANNER_TOOLS, thinking: NEW_EPOCH.flags,
      maxPromptTokens: 1_000_000, promptTokenCounter: new PromptTokenCounter(),
    });
    const totalContextTokens = exact.promptTokenCount + COMPACTION_WINDOW_MARGIN_TOKENS + COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS - shortBy;
    initialFitIndex = bodies.length;
    const compactor = new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, config, baseUrl: getConfiguredEngineBaseUrl(config), model: 'mock-model',
      timeoutMs: 5_000, totalContextTokens, compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, useEstimatedTokensOnly: false,
      mockResponses: [{ content: 'SUMMARY BODY' }], tokenUsage: new TokenUsageTracker(config, true),
      logger: { path: 'memory', write: (event) => { logged.push(event); } }, abortSignal: undefined, promptTokenCounter: new PromptTokenCounter(),
    });
    await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return bodyTokenCount(content, parsed);
    },
  });

  assert.equal(Array.isArray(bodies[initialFitIndex]?.text), true);
  const recounts = bodies.slice(initialFitIndex + 1)
    .filter((body) => Array.isArray(body.text) || (typeof body.text === 'string' && body.text.includes(instruction)));
  const toolContents = EncodedMessagesSchema.parse(recounts.at(-1)?.text)
    .filter((message) => message.role === 'tool')
    .map((message) => message.content ?? '');
  const trim = RequestTrimmedEventSchema.parse(logged.find((event) => event.kind === 'turn_compaction_request_trimmed'));
  return { recounts, toolContents, elidedToolOutputCount: trim.elidedToolOutputCount };
}

test('elision subtracts each output\'s own count and refits the summary request once', async () => {
  // One and a half savings short of the summary minimum: one elision falls short, two cover it.
  const { recounts, toolContents, elidedToolOutputCount } = await elideOnStub(ELISION_SAVING + Math.floor(ELISION_SAVING / 2));

  assert.equal(recounts.length, 1);
  assert.deepEqual(toolContents.map((content) => ELIDED_TOOL_OUTPUT.test(content)), [true, true, false, false]);
  assert.deepEqual(toolContents.slice(2), ['C'.repeat(ELISION_OUTPUT_LENGTH), 'D'.repeat(ELISION_OUTPUT_LENGTH)]);
  assert.equal(elidedToolOutputCount, 2);
});

test('a prompt already past the window counts its whole overshoot into the shortfall and still refits once', async () => {
  // The overshoot plus the summary minimum needs four elisions; a clamped shortfall would refit after two.
  const { recounts, toolContents, elidedToolOutputCount } = await elideOnStub(
    COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS + ELISION_SAVING + Math.floor(ELISION_SAVING / 2),
  );

  assert.equal(recounts.length, 1);
  assert.deepEqual(toolContents.map((content) => ELIDED_TOOL_OUTPUT.test(content)), [true, true, true, true]);
  assert.equal(elidedToolOutputCount, 4);
});

test('a summary request rejected as too long is not resent', async () => {
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${errorFrame({ message: 'Job requires 666 pages (only 665 available)', type: 'invalid_request_error',
        param: null, code: 'context_length_exceeded' })}\n\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => error ? reject(error) : resolve());
  });
  const config = mockOfflineSiftConfig();
  try {
    const compactor = new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, config, baseUrl: `http://127.0.0.1:${getAddressInfo(server).port}`,
      model: 'mock-model', timeoutMs: 5_000, totalContextTokens: 32_000, compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS,
      useEstimatedTokensOnly: true, mockResponses: undefined, tokenUsage: new TokenUsageTracker(config, true), logger: null, abortSignal: undefined,
      promptTokenCounter: new PromptTokenCounter(),
    });
    await assert.rejects(
      compactor.compact({ taskId: 't1', turn: 93, messages: transcript(), mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH }),
      /planner_compaction_failed attempts=1 turn=93 last_error=.*Provider rejected the prompt as too long/u,
    );
    assert.equal(requests, 1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
