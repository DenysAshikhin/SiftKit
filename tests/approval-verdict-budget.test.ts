import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_VERDICT_REASONING_BUDGET_MESSAGE,
  requestApprovalVerdict,
} from '../src/repo-search/planner-protocol.ts';
import type { SiftConfig } from '../src/config/types.ts';
import { mockModelPreset, mockSiftConfig } from './helpers/mock-config.ts';
import { asObject } from './helpers/dashboard-http.ts';
import { buildReasoningDeltas, startFakeChatServer } from './helpers/fake-chat-server.ts';
import { baseVerdictOptions, VERDICT_FIXTURE_REQUEST } from './helpers/approval-verdict-fixture.ts';
import { APPROVER_SYSTEM_PROMPT } from '../src/repo-search/approval-review-policy.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';

const VERDICT = '{"verdict":"deny","reason":"introduces a remote-execution dropper"}';

// A believable exl3 preset: preset values are the sole source of samplers and template kwargs.
// A tiny ReasoningBudget on the preset must NOT win: the verdict overrides it to 1024.
function exl3Config(baseUrl: string): SiftConfig {
  const preset = mockModelPreset({
    id: 'budget-verdict-test',
    label: 'budget verdict test',
    Backend: 'exl3',
    Reasoning: 'on',
    ReasoningContent: true,
    PreserveThinking: true,
    ReasoningEffort: 'xhigh',
    ReasoningBudget: 8,
    BaseUrl: baseUrl,
  });
  return mockSiftConfig({
    Server: { ModelPresets: { Presets: [preset], ActivePresetId: 'budget-verdict-test' } },
  });
}

function verdictOptions(baseUrl: string) {
  return {
    config: exl3Config(baseUrl),
    baseUrl,
    model: 'mock',
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    ...baseVerdictOptions(),
    timeoutMs: 30_000,
  };
}

test('a verdict sends its own budget and message to the engine in one request', async () => {
  const fake = await startFakeChatServer({ content: VERDICT, reasoningDeltas: buildReasoningDeltas(20, 8) });
  try {
    const response = await requestApprovalVerdict(verdictOptions(fake.baseUrl));
    assert.equal(fake.requestCount(), 1);
    const body = fake.bodyAt(0);
    assert.equal(body.reasoning_budget_tokens, 1024);
    assert.equal(body.reasoning_budget_message, `\n\n${APPROVAL_VERDICT_REASONING_BUDGET_MESSAGE}`);
    assert.ok(!('response_prefix' in body));
    // Thinking stays on at render time; the engine enforces the budget.
    assert.equal(asObject(body.chat_template_kwargs).enable_thinking, true);
    assert.equal(response.text, VERDICT);
    assert.equal(response.thinkingBudgetExhausted, undefined);
  } finally {
    await fake.close();
  }
});

test('a verdict whose reasoning ends with the budget message is marked exhausted', async () => {
  const fake = await startFakeChatServer({
    content: VERDICT,
    reasoningDeltas: [...buildReasoningDeltas(3, 8), `\n\n${APPROVAL_VERDICT_REASONING_BUDGET_MESSAGE}`],
  });
  try {
    const response = await requestApprovalVerdict(verdictOptions(fake.baseUrl));
    assert.equal(fake.requestCount(), 1);
    assert.equal(response.text, VERDICT);
    assert.equal(response.thinkingBudgetExhausted, true);
  } finally {
    await fake.close();
  }
});

test('a verdict request sends only the approver prompt and the proposed call, with the agent tools and no tool choice', async () => {
  const fake = await startFakeChatServer({ content: VERDICT, reasoningDeltas: buildReasoningDeltas(1, 8) });
  try {
    await requestApprovalVerdict(verdictOptions(fake.baseUrl));
    const body = fake.bodyAt(0);
    assert.deepEqual(body.messages, [
      { role: 'system', content: APPROVER_SYSTEM_PROMPT },
      { role: 'user', content: VERDICT_FIXTURE_REQUEST },
    ]);
    assert.equal(body.tool_choice, 'none');
    assert.deepEqual(body.tools, baseVerdictOptions().tools);
  } finally {
    await fake.close();
  }
});
