import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { z } from 'zod';

import {
  COMPACTION_SUMMARY_MARKER,
  CONTINUE_WORK_MESSAGE,
  TranscriptCompactor,
} from '../src/repo-search/engine/transcript-compactor.ts';
import { TaskResultSchema } from '../src/repo-search/engine/task-loop-support.ts';
import { TokenUsageTracker } from '../src/repo-search/engine/token-usage.ts';
import { COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, compactionWireGapReservationTokens, TurnBudget } from '../src/repo-search/engine/turn-budget.ts';
import type { JsonSerializable } from '../src/lib/json-types.ts';
import type { JsonLogger } from '../src/repo-search/types.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import {
  captureExecutingPlannerRequest,
  compactionHistorySharesExecutingPrefix,
  resolveRepoSearchPlannerToolDefinitions,
  serializeProtocolMessages,
} from '../src/repo-search/planner-protocol.ts';
import { findPlannerContextViolation, type ChatMessage } from '../src/repo-search/planner-chat-message.ts';
import { buildMockScorecard, TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';
import { mockOfflineSiftConfig } from './helpers/mock-config.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { getAddressInfo } from './helpers/dashboard-http.ts';
import { buildTabbyUsage, errorFrame, sendChatCompletionSse } from './helpers/streaming-client.ts';
import type { MockPlannerResponseInput } from '../src/planner-protocol/mock-response.ts';
import { toProtocolTools } from '../src/providers/inference.ts';
import { PROMPT_COMPACTION_RESERVE_TOKENS } from '../src/lib/context-token-budget.ts';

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

  // 12,000 tokens leave the small summary prompt room under the wire-gap reservation; the
  // retained trigger is 10,000 tokens, which would force a trim if it leaked into the fit.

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
  assert.equal(totalContextTokens - compactionWireGapReservationTokens(0) - COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS < 0, true);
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
    // 4 characters per token: about 29k tokens leave less than the wire-gap reservation of the 32k window.
    const recentOutput = 'B'.repeat(4_000 * 4);
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM PROMPT' },
      { role: 'assistant', content: `${COMPACTION_SUMMARY_MARKER}\nEARLIER SUMMARY` },
      { role: 'user', content: 'TASK: add notes.txt' },
      { role: 'assistant', content: 'DECISION ONE', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(25_000 * 4) },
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
    assert.equal(trim.afterPromptTokenCount <= 32_000 - compactionWireGapReservationTokens(trim.afterPromptTokenCount) - COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
    assert.equal(logged.some((event) => event.kind === 'turn_compaction_prompt_overflow_fail'), false);
    assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
  } finally {
    await closeServer(server);
  }
});

// Run e4dee97b: a ~165,900 local count in a 170,240 window ran +8,805 over on the wire; the oldest output is shrunk first.
test('a near-window 170k summary request shrinks its oldest tool output before the doomed send', async () => {
  const logged: Array<Record<string, JsonSerializable>> = [];
  const totalContextTokens = 170_240;
  const { compactor, capturedRequests, server } = await startCapturingCompactor(totalContextTokens, logged);
  try {
    const recentOutput = 'B'.repeat(5_000 * 4);
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM PROMPT' },
      { role: 'user', content: 'TASK: fix the build' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(160_000 * 4) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c2', content: recentOutput },
      { role: 'user', content: 'latest user intent' },
    ];

    const outcome = await compactor.compact({ taskId: 't1', turn: 93, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

    assert.equal(outcome.summaryText, 'SUMMARY BODY');
    const captured = capturedRequests[0];
    assert.ok(captured);
    assert.equal(captured.messages[1]?.content, 'TASK: fix the build');
    assert.match(captured.messages[3]?.content ?? '', ELIDED_TOOL_OUTPUT);
    assert.equal(captured.messages[5]?.content, recentOutput);

    const trim = RequestTrimmedEventSchema.parse(logged.find((event) => event.kind === 'turn_compaction_request_trimmed'));
    assert.equal(trim.elidedToolOutputCount, 1);
    // The full request was a 170k-class local count, doomed by the measured +8,805 inflation.
    assert.equal(trim.beforePromptTokenCount + 8_805 > totalContextTokens, true);
    assert.equal(trim.afterPromptTokenCount <= totalContextTokens - compactionWireGapReservationTokens(trim.afterPromptTokenCount) - COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS, true);
    assert.equal(logged.some((event) => event.kind === 'turn_compaction_prompt_overflow_fail'), false);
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

// The crash-recovery shape: a small-context run (10,000-token window, a few hundred tokens of
// history) used to die with planner_compaction_prompt_overflow because the flat 9,984
// reservation ate the whole window; the reservation must scale with the request it protects.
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

// A 9,000-token window used to be smaller than the flat 9,984 wire-gap reservation plus the
// summary minimum, so the run died at the one call that should save it; with the reservation
// scaled to the request the same prompt-limit transcript now compacts.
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

// The reservation must scale with the request it protects: the measured wire inflation is a
// share of the prompt (8,805 over 152,593 = 5.77%), so a 10k-class request reserves a small
// fraction of what a 165k-class one does, and the 1,280 base is the page margin plus slack.
test('the wire-gap reservation scales with the request size', () => {
  assert.equal(compactionWireGapReservationTokens(152_593), 10_496);
  assert.equal(compactionWireGapReservationTokens(165_871), 11_264);
  assert.equal(compactionWireGapReservationTokens(10), 1_280);
  assert.equal(compactionWireGapReservationTokens(0), 1_280);
  const smallRequest = compactionWireGapReservationTokens(707);
  const largeRequest = compactionWireGapReservationTokens(165_871);
  assert.equal(smallRequest < largeRequest, true);
  assert.equal(smallRequest * 4 <= largeRequest, true);
});

// Between the prompt limit and the physical window the generation budget is whatever the
// window actually leaves: below the reserve ceiling, above the summary minimum.
test('a transcript near the physical window clamps the generation budget below the reserve', async () => {
  const totalContextTokens = 32_000;
  const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens, maxTurns: 45 });
  const logged: Array<Record<string, JsonSerializable>> = [];
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens, { path: 'memory', write: (event) => { logged.push(event); } });
  // 4 characters per token: leaves roughly 12,000 tokens of the 32,000-token window, above
  // the wire-gap reservation and the summary minimum.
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
// The content is sized so the kept-reasoning fit overflows the wire-gap reservation while the
// stripped request still leaves the full generation split.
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
  });
  const executing = captureExecutingPlannerRequest(serializeProtocolMessages(executingPrefix, false), flags, PLANNER_TOOLS, 0);

  const outcome = await compactor.compact({ taskId: 't1', turn: 1, messages, mockResponseIndex: 0,
    retention: { kind: 'continue_work' }, cacheOrigin: { kind: 'planner', executing } });

  assert.equal(outcome.summaryText, 'SUMMARY BODY');
  // The branch guard never fired, so the summarizer answered on the first attempt.
  assert.equal(logged.some((event) => event.kind === 'turn_compaction_summary_retry'), false);
});

test('the summary budget leaves the wire-gap reservation below the physical window', async () => {
  const totalContextTokens = 32_000;
  const compactor = makeCompactor([{ content: 'SUMMARY BODY' }], totalContextTokens);
  // 4 characters per token: the 20,000-token transcript leaves 12,000 of the window before the
  // request's own wire-gap reservation.
  const messages: ChatMessage[] = [
    { role: 'system', content: 'SYSTEM PROMPT' },
    { role: 'assistant', content: 'H'.repeat((totalContextTokens - 12_000) * 4) },
    { role: 'user', content: 'latest user intent' },
  ];

  const outcome = await compactor.compact({ taskId: 't1', turn: 9, messages, mockResponseIndex: 0, retention: { kind: 'continue_work' }, cacheOrigin: NEW_EPOCH });

  // The prompt is at least 20,000 tokens, and the reservation grows with the request.
  assert.equal(outcome.summaryGenerationTokenBudget <= 12_000 - compactionWireGapReservationTokens(20_000), true);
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
