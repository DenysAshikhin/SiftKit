import test, { before, after } from 'node:test';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';

const isolatedRuntime = new IsolatedRuntime();
before(() => isolatedRuntime.start());
after(() => isolatedRuntime.close());
import assert from 'node:assert/strict';
import os from 'node:os';
import { InferenceClient } from '../src/llm-protocol/inference-client.ts';
import {
  PLANNER_REASONING_BUDGET_MESSAGE,
  requestContextCompactionSummary,
  requestRepoSearchPlannerProtocolAction,
} from '../src/repo-search/planner-protocol.ts';
import { runTaskLoop } from '../src/repo-search/engine.ts';
import { mockModelPreset, mockSiftConfig } from './helpers/mock-config.ts';
import { CollectingProgressWriter } from './helpers/collecting-progress-writer.ts';
import { createEmptyPresetSystemContext } from './helpers/empty-preset-system-context.ts';
import {
  buildReasoningDeltas,
  FAKE_PROMPT_USAGE,
  startFakeChatServer,
  type FakeChatServer,
  type FakeChatServerOptions,
} from './helpers/fake-chat-server.ts';
import type { SiftConfig } from '../src/config/types.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { TEST_THROUGHPUT_AUDIT, TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';

// Request 1 streams some reasoning, then the finish action; later requests answer with the action alone.
const FINISH_STREAM = {
  content: '{"action":"finish","output":"done"}',
  reasoningDeltas: buildReasoningDeltas(10, 8),
} satisfies FakeChatServerOptions;

function budgetedConfig(
  opts: { baseUrl?: string; stockBudgetMessage?: boolean; reasoningBudget?: number } = {},
): SiftConfig {
  const preset = mockModelPreset({
    id: 'budget-test',
    label: 'budget test',
    Reasoning: 'on',
    ReasoningBudget: opts.reasoningBudget ?? 8,
    // stockBudgetMessage keeps the normalized default so tests can exercise the
    // "user did not customize the message" branch.
    ...(opts.stockBudgetMessage ? {} : { ReasoningBudgetMessage: 'Answer now.' }),
    // exl3 resolves its base URL from the preset, so token-count probes must
    // target the fake server rather than a real runtime port.
    ...(opts.baseUrl ? { BaseUrl: opts.baseUrl } : {}),
  });
  return mockSiftConfig({
    Server: { ModelPresets: { Presets: [preset], ActivePresetId: 'budget-test' } },
  });
}

async function runStreamingPlanner(baseUrl: string, config: SiftConfig): Promise<Awaited<ReturnType<typeof requestRepoSearchPlannerProtocolAction>>> {
  return requestRepoSearchPlannerProtocolAction({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl,
    model: 'mock',
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 5000,
    maxTokens: 64,
    thinkingEnabled: true,
    reasoningContentEnabled: false,
    preserveThinking: false,
    stage: 'planner_action',
    tools: [],
    responseSchema: null,
    onThinkingDelta: () => {},
  });
}

function chatOnce(
  fake: FakeChatServer,
  config: SiftConfig,
  reasoningOverride?: 'on' | 'off',
): ReturnType<InferenceClient['chat']> {
  return new InferenceClient().chat({
    throughputAudit: TEST_THROUGHPUT_AUDIT,
    config,
    baseUrl: fake.baseUrl,
    model: 'mock',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 64,
    allowedToolNames: [],
    retry: false,
    ...(reasoningOverride ? { reasoningOverride } : {}),
  });
}

test('exl3 with reasoning on sends the preset budget to the engine in one request', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    const response = await runStreamingPlanner(fake.baseUrl, budgetedConfig());

    assert.equal(fake.requestCount(), 1);
    const body = fake.bodyAt(0);
    assert.equal(body.reasoning_budget_tokens, 8);
    assert.equal(body.reasoning_budget_message, '\n\nAnswer now.');
    assert.ok(!('response_prefix' in body));
    assert.match(response.text, /"action"\s*:\s*"finish"/u);
    assert.equal(response.thinkingBudgetExhausted, undefined);

    // Usage comes from the single request only.
    const { first } = FAKE_PROMPT_USAGE;
    assert.equal(response.promptCacheTokens, first.cachedTokens);
    assert.equal(response.promptEvalTokens, first.promptTokens - first.cachedTokens);
  } finally {
    await fake.close();
  }
});

test('the budget applies when reasoning comes from the preset default', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await chatOnce(fake, budgetedConfig());
    assert.equal(fake.requestCount(), 1);
    assert.equal(fake.bodyAt(0).reasoning_budget_tokens, 8);
  } finally {
    await fake.close();
  }
});

test('no budget fields are sent with reasoning off', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await chatOnce(fake, budgetedConfig(), 'off');
    const body = fake.bodyAt(0);
    assert.ok(!('reasoning_budget_tokens' in body));
    assert.ok(!('reasoning_budget_message' in body));
  } finally {
    await fake.close();
  }
});

test('reasoning that ends with the budget message marks the budget exhausted', async () => {
  const fake = await startFakeChatServer({ ...FINISH_STREAM, reasoningDeltas: ['r00......', '\n\nAnswer now.'] });
  try {
    const response = await runStreamingPlanner(fake.baseUrl, budgetedConfig());

    assert.equal(fake.requestCount(), 1);
    assert.equal(response.thinkingBudgetExhausted, true);
    assert.ok(response.thinkingText.trimEnd().endsWith('Answer now.'));
    assert.match(response.text, /"action"\s*:\s*"finish"/u);
  } finally {
    await fake.close();
  }
});

function requestCompactionSummary(
  fake: FakeChatServer,
  config: SiftConfig,
  maxTokens: number,
  reasoningBudgetTokens = 8,
): ReturnType<typeof requestContextCompactionSummary> {
  const flags = {
    thinkingEnabled: true,
    reasoningContentEnabled: false,
    preserveThinking: false,
  };
  return requestContextCompactionSummary({
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    config,
    baseUrl: fake.baseUrl,
    model: 'mock',
    messages: [{ role: 'user', content: 'large history' }],
    instruction: 'Summarize the history.',
    timeoutMs: 5_000,
    maxTokens,
    reasoningBudgetTokens,
    cacheOrigin: { kind: 'new_epoch', flags, tools: [] },
  });
}

test('a compaction summary sends its own budget and message instead of the preset', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    const config = budgetedConfig({ baseUrl: fake.baseUrl, reasoningBudget: 100_000 });
    await requestCompactionSummary(fake, config, 12);

    assert.equal(fake.requestCount(), 1);
    const body = fake.bodyAt(0);
    assert.equal(body.max_tokens, 12);
    assert.equal(body.reasoning_budget_tokens, 8);
    assert.match(String(body.reasoning_budget_message), /Output the context compaction summary now\.$/u);
  } finally {
    await fake.close();
  }
});

test('a compaction with no room to think sends a zero budget, not the preset budget', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    const config = budgetedConfig({ baseUrl: fake.baseUrl, reasoningBudget: 100_000 });
    await requestCompactionSummary(fake, config, 12, 0);

    assert.equal(fake.bodyAt(0).reasoning_budget_tokens, 0);
  } finally {
    await fake.close();
  }
});

test('planner reasoningBudgetMessage overrides the preset message', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await requestRepoSearchPlannerProtocolAction({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config: budgetedConfig(),
      baseUrl: fake.baseUrl,
      model: 'mock',
      messages: [{ role: 'user', content: 'hi' }],
      timeoutMs: 5000,
      maxTokens: 64,
      thinkingEnabled: true,
      reasoningContentEnabled: false,
      preserveThinking: false,
      stage: 'planner_action',
      tools: [],
      responseSchema: null,
      onThinkingDelta: () => {},
      reasoningBudgetMessage: 'Emit the next action.',
    });

    assert.equal(fake.requestCount(), 1);
    assert.equal(fake.bodyAt(0).reasoning_budget_message, '\n\nEmit the next action.');
  } finally {
    await fake.close();
  }
});

async function runBudgetedTaskLoop(
  baseUrl: string,
  loopKind: 'repo-search' | 'chat',
  opts: { stockBudgetMessage?: boolean } = {},
): Promise<void> {
  await runTaskLoop(
    { id: loopKind, question: 'hi' },
    {
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(),
      repoRoot: os.tmpdir(),
      systemContext: createEmptyPresetSystemContext(),
      config: budgetedConfig({ baseUrl, stockBudgetMessage: opts.stockBudgetMessage }),
      runtimeProfile: new RepoSearchRuntimeProfile(loopKind),
      model: 'mock',
      baseUrl,
      maxTurns: 2,
      maxInvalidResponses: 2,
      minToolCallsBeforeFinish: 0,
      ...(loopKind === 'chat' ? { plannerToolDefinitions: [] } : {}),
      mockCommandResults: {},
      progressWriter: new CollectingProgressWriter(),
    },
  );
}

test('repo-search loop sends the planner action budget message', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await runBudgetedTaskLoop(fake.baseUrl, 'repo-search', { stockBudgetMessage: true });

    assert.ok(fake.requestCount() >= 1);
    assert.equal(fake.bodyAt(0).reasoning_budget_message, `\n\n${PLANNER_REASONING_BUDGET_MESSAGE}`);
  } finally {
    await fake.close();
  }
});

test('repo-search loop keeps a user-customized preset budget message', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await runBudgetedTaskLoop(fake.baseUrl, 'repo-search');

    assert.ok(fake.requestCount() >= 1);
    assert.equal(fake.bodyAt(0).reasoning_budget_message, '\n\nAnswer now.');
  } finally {
    await fake.close();
  }
});

test('chat loop keeps the preset budget message', async () => {
  const fake = await startFakeChatServer(FINISH_STREAM);
  try {
    await runBudgetedTaskLoop(fake.baseUrl, 'chat');

    assert.ok(fake.requestCount() >= 1);
    assert.equal(fake.bodyAt(0).reasoning_budget_message, '\n\nAnswer now.');
  } finally {
    await fake.close();
  }
});
