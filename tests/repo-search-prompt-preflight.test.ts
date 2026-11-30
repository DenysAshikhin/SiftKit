import test from 'node:test';
import assert from 'node:assert/strict';

import { preflightPlannerPromptBudget } from '../src/repo-search/prompt-budget.ts';
import { PromptTokenCounter } from '../src/providers/prompt-token-counter.ts';
import type { InferenceBackendId } from '../src/config/types.ts';
import type { SiftConfig } from '../src/config/index.ts';
import { isJsonObject, type JsonObject } from '../src/lib/json-types.ts';
import type { ChatMessage } from '../src/repo-search/planner-chat-message.ts';
import type { PlannerThinkingFlags } from '../src/repo-search/planner-protocol.ts';
import type { InferenceToolDefinition } from '../src/llm-protocol/types.ts';
import { withTestEnvAndServer, type Dict } from './_test-helpers.ts';
import { asRuntimeSiftConfig } from './helpers/mock-config.ts';

function activateEngine(config: SiftConfig, engine: InferenceBackendId): SiftConfig {
  const preset = config.Server.ModelPresets.Presets[0];
  if (!preset) {
    throw new Error('Stub config has no model preset to activate.');
  }
  preset.Backend = engine;
  config.Server.ModelPresets.ActivePresetId = preset.id;
  return config;
}

// A message-body request counts as its JSON size and a plain-text tail as its length, so both are distinguishable.
function bodyTokenCount(content: string, parsed: Dict): number {
  return Array.isArray(parsed.text) ? JSON.stringify(parsed).length : content.length;
}

function templateKwargs(body: Dict | undefined): JsonObject {
  const kwargs = body?.chat_template_kwargs;
  if (!isJsonObject(kwargs)) {
    throw new Error('The encode body carries no chat_template_kwargs.');
  }
  return kwargs;
}

const GREP_TOOL = {
  type: 'function',
  function: { name: 'grep', description: 'search the repository', parameters: { type: 'object' } },
} satisfies InferenceToolDefinition;

const THINKING_ON: PlannerThinkingFlags = { thinkingEnabled: true, reasoningContentEnabled: false, preserveThinking: false };
const THINKING_OFF: PlannerThinkingFlags = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };

const TURN_ONE: ChatMessage[] = [{ role: 'user', content: 'turn one' }];
const TURN_TWO: ChatMessage[] = [...TURN_ONE, { role: 'assistant', content: 'turn two' }];

test('preflight counts the messages and tools through the chat template', async () => {
  const bodies: Dict[] = [];
  await withTestEnvAndServer(async ({ stub }) => {
    const config = activateEngine(asRuntimeSiftConfig(stub.state.config), 'exl3');

    const counted = await preflightPlannerPromptBudget({
      config, messages: TURN_ONE, tools: [GREP_TOOL], thinking: THINKING_ON, maxPromptTokens: 8_000, promptTokenCounter: new PromptTokenCounter(),
    });
    await preflightPlannerPromptBudget({ config, messages: TURN_ONE, tools: [GREP_TOOL], thinking: THINKING_OFF, maxPromptTokens: 8_000, promptTokenCounter: new PromptTokenCounter() });

    const [thinkingBody, plainBody] = bodies;
    assert.deepEqual(thinkingBody?.text, [{ role: 'user', content: 'turn one' }]);
    assert.deepEqual(templateKwargs(thinkingBody).tools, [GREP_TOOL]);
    assert.equal(templateKwargs(thinkingBody).enable_thinking, true);
    assert.equal(templateKwargs(plainBody).enable_thinking, false);
    assert.equal(counted.promptTokenCount, JSON.stringify(thinkingBody).length);
    assert.equal(counted.tokenCountSource, 'exl3');
    assert.equal(counted.ok, true);
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return bodyTokenCount(content, parsed);
    },
  });
});

test('a repeated preflight tokenizes only the appended message as plain text', async () => {
  const bodies: Dict[] = [];
  await withTestEnvAndServer(async ({ stub }) => {
    const config = activateEngine(asRuntimeSiftConfig(stub.state.config), 'exl3');
    const promptTokenCounter = new PromptTokenCounter();
    const preflight = (messages: ChatMessage[]) => preflightPlannerPromptBudget({
      config, messages, tools: [GREP_TOOL], thinking: THINKING_ON, maxPromptTokens: 8_000, promptTokenCounter,
    });

    const first = await preflight(TURN_ONE);
    const second = await preflight(TURN_TWO);

    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.text, 'assistant\n\nturn two\n');
    // The drift allowance is not part of the prompt size.
    assert.equal(second.promptTokenCount, first.promptTokenCount + 'assistant\n\nturn two\n'.length);
    assert.equal(second.promptChars > first.promptChars, true);
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return bodyTokenCount(content, parsed);
    },
  });
});

test('an unreachable tokenizer falls back to the estimate and keeps the last good count', async () => {
  const bodies: Dict[] = [];
  let available = true;
  await withTestEnvAndServer(async ({ stub }) => {
    const config = activateEngine(asRuntimeSiftConfig(stub.state.config), 'exl3');
    const promptTokenCounter = new PromptTokenCounter();
    const preflight = (messages: ChatMessage[]) => preflightPlannerPromptBudget({
      config, messages, tools: [GREP_TOOL], thinking: THINKING_ON, maxPromptTokens: 8_000, promptTokenCounter,
    });

    await preflight(TURN_ONE);
    available = false;
    const estimated = await preflight(TURN_TWO);
    available = true;
    await preflight([...TURN_TWO, { role: 'user', content: 'turn three' }]);

    assert.equal(estimated.tokenCountSource, 'estimate');
    assert.equal(estimated.tokenizationAttempted, true);
    assert.equal(estimated.promptTokenCount > 0, true);
    assert.equal(bodies.at(-1)?.text, 'assistant\n\nturn two\nuser\n\nturn three\n');
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return available ? bodyTokenCount(content, parsed) : null;
    },
  });
});

test('preflight without a config estimates without calling the engine', async () => {
  const bodies: Dict[] = [];
  await withTestEnvAndServer(async () => {
    const estimated = await preflightPlannerPromptBudget({
      messages: TURN_ONE, tools: [GREP_TOOL], thinking: THINKING_ON, maxPromptTokens: 8_000, promptTokenCounter: new PromptTokenCounter(),
    });

    assert.equal(estimated.tokenCountSource, 'estimate');
    assert.equal(estimated.tokenizationAttempted, false);
    assert.equal(estimated.promptChars, `user\n\nturn one\n${JSON.stringify([GREP_TOOL])}`.length);
    assert.equal(bodies.length, 0);
  }, {
    tokenizeTokenCount: (content, parsed) => {
      bodies.push(parsed);
      return bodyTokenCount(content, parsed);
    },
  });
});
