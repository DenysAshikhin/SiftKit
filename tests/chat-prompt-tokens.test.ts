import test from 'node:test';
import assert from 'node:assert/strict';

import { SIFT_IMAGE_TOKEN_ESTIMATE } from '../src/config/constants.ts';
import type { JsonObject } from '../src/lib/json-types.ts';
import type { TokenEncodeTarget } from '../src/llm-protocol/inference-client.ts';
import type { InferenceChatMessage } from '../src/llm-protocol/types.ts';
import {
  CHAT_MESSAGE_DRIFT_TOKENS,
  countChatPromptTokens,
  type CountableChatMessage,
} from '../src/providers/chat-prompt-tokens.ts';
import { PromptTokenCounter } from '../src/providers/prompt-token-counter.ts';
import { countFakeTokens, FakeTabbyLauncher, renderFakeChatTemplate } from './helpers/in-process-tabby.ts';
import { acquireChildPortLease, type ChildPortLease } from './helpers/test-endpoints.ts';

/** An in-process fake TabbyAPI counting one token per character. */
class FakeEngine implements AsyncDisposable {
  readonly launcher: FakeTabbyLauncher;
  private readonly lease: ChildPortLease;

  private constructor(launcher: FakeTabbyLauncher, lease: ChildPortLease) {
    this.launcher = launcher;
    this.lease = lease;
  }

  static async start(rejectTokenize = false): Promise<FakeEngine> {
    const lease = await acquireChildPortLease('chat-prompt-tokens');
    const launcher = new FakeTabbyLauncher({ port: lease.port, tokenizeCharsPerToken: 1, rejectTokenize });
    launcher.launch({ command: 'fake-tabby', args: [], workingDirectory: '.', environment: {} });
    while (!launcher.serving) await new Promise((resolve) => setImmediate(resolve));
    return new FakeEngine(launcher, lease);
  }

  get target(): TokenEncodeTarget {
    return { baseUrl: this.launcher.baseUrl };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.launcher.stopAll();
    await this.lease.release();
  }
}

const TEMPLATE_KWARGS = { enable_thinking: true, reasoning_effort: 'medium' };
const TOOLS = [{
  type: 'function',
  function: { name: 'read_file', description: 'Reads a file.', parameters: { type: 'object' } },
}];
const OPENING = [
  { role: 'system', content: 'You search the repository.' },
  { role: 'user', content: 'Find the counter.' },
];
const ASSISTANT = {
  role: 'assistant',
  content: 'Reading.',
  tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
};
const TOOL_RESULT = { role: 'tool', tool_call_id: 'call-1', content: 'file text' };
const TURN = [...OPENING, ASSISTANT, TOOL_RESULT];

function count(
  engine: FakeEngine,
  counter: PromptTokenCounter,
  messages: readonly CountableChatMessage[],
  tools: readonly JsonObject[] = TOOLS,
  limitTokens = 1_000_000,
) {
  return countChatPromptTokens(counter, {
    target: engine.target,
    model: 'chat-model',
    messages,
    tools,
    templateKwargs: TEMPLATE_KWARGS,
    limitTokens,
  });
}

test('a first count renders the messages and tools through the chat template exactly', async () => {
  await using engine = await FakeEngine.start();
  const counter = new PromptTokenCounter();

  const first = await count(engine, counter, OPENING);

  assert.equal(engine.launcher.encodeRequests.length, 1);
  assert.deepEqual(engine.launcher.encodeRequests[0]?.body, {
    text: OPENING,
    chat_template_kwargs: { ...TEMPLATE_KWARGS, tools: TOOLS },
  });
  assert.equal(first.ok, true);
  assert.equal(first.tokenCount, countFakeTokens(renderFakeChatTemplate(OPENING, TOOLS), 1));
  assert.equal(first.driftTokens, 0);
  assert.equal(first.imageTokens, 0);

  const appended = await count(engine, counter, TURN);

  const tail = 'assistant\n\nReading.\nread_file{"path":"a.ts"}\ntool\n\nfile text\n';
  assert.deepEqual(engine.launcher.encodeRequests[1]?.body, { text: tail, add_bos_token: false });
  assert.equal(appended.ok, true);
  assert.equal(appended.tokenCount, first.tokenCount + countFakeTokens(tail, 1));
  assert.equal(appended.driftTokens, 2 * CHAT_MESSAGE_DRIFT_TOKENS);
  assert.ok(appended.plainText.endsWith(`${tail}${JSON.stringify(TOOLS)}`));
});

test('a count whose drift allowance could reach the limit is recounted exactly', async () => {
  await using engine = await FakeEngine.start();
  const counter = new PromptTokenCounter();
  const exactTokens = countFakeTokens(renderFakeChatTemplate(TURN, TOOLS), 1);
  await count(engine, counter, OPENING);

  const recounted = await count(engine, counter, TURN, TOOLS, exactTokens + 1);

  assert.equal(engine.launcher.encodeRequests.length, 3);
  assert.deepEqual(engine.launcher.encodeRequests[2]?.body.text, TURN);
  assert.equal(recounted.ok, true);
  assert.equal(recounted.tokenCount, exactTokens);
  assert.equal(recounted.driftTokens, 0);
});

test('images are left out of the exact body and counted as the flat allowance', async () => {
  await using engine = await FakeEngine.start();
  const text = { type: 'text', text: 'Describe this.' };
  const messages = [{
    role: 'user',
    content: [text, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  }];

  const counted = await count(engine, new PromptTokenCounter(), messages, []);

  assert.deepEqual(engine.launcher.encodeRequests[0]?.body, {
    text: [{ role: 'user', content: [text] }],
    chat_template_kwargs: TEMPLATE_KWARGS,
  });
  assert.equal(counted.imageTokens, SIFT_IMAGE_TOKEN_ESTIMATE);
  assert.equal(counted.ok, true);
  assert.equal(counted.tokenCount, countFakeTokens(renderFakeChatTemplate([{ role: 'user', content: [text] }]), 1));
});

test('every sent reasoning block counts, before or after the last user message', async () => {
  await using engine = await FakeEngine.start();
  const messages: InferenceChatMessage[] = [
    { role: 'user', content: 'First.' },
    { role: 'assistant', content: 'Early.', reasoning_content: 'early thought' },
    { role: 'user', content: 'Second.' },
    { role: 'assistant', content: 'Late.', reasoning_content: [{ type: 'text', text: 'late thought' }] },
  ];

  // TabbyAPI preserves reasoning whenever a message carries it, so no template setting drops it.
  const counted = await count(engine, new PromptTokenCounter(), messages, []);

  assert.equal(counted.plainText, 'user\n\nFirst.\nassistant\nearly thought\nEarly.\nuser\n\nSecond.\nassistant\nlate thought\nLate.\n');
});

test('a failed tokenization reports not-ok with the prompt plain text', async () => {
  await using engine = await FakeEngine.start(true);

  const failed = await count(engine, new PromptTokenCounter(), OPENING);

  assert.equal(failed.ok, false);
  // A failed count carries no token numbers, only why it failed.
  assert.equal('tokenCount' in failed, false);
  assert.equal('driftTokens' in failed, false);
  assert.ok(failed.plainText.includes('Find the counter.'));
  if (!failed.ok) assert.notEqual(failed.tokenization.status, 'completed');
});
