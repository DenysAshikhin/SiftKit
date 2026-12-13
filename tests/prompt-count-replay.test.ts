import test from 'node:test';
import assert from 'node:assert/strict';

import type { ReplayTurn } from '../bench/prompt-count/replay.ts';
import { PromptReplay } from '../bench/prompt-count/replay.ts';

const TOKENIZER_JSON = JSON.stringify({
  version: '1.0',
  truncation: null,
  padding: null,
  added_tokens: [
    { id: 6, content: '<turn_end>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
  ],
  normalizer: null,
  pre_tokenizer: { type: 'Whitespace' },
  post_processor: null,
  decoder: null,
  model: {
    type: 'WordLevel',
    vocab: { '<unk>': 0, assistant: 1, hello: 2, thought: 3, user: 4, world: 5, '<turn_end>': 6 },
    unk_token: '<unk>',
  },
});

const TEMPLATE = [
  "{% for message in messages %}{{ message['role'] }}:{{ message['content'] }}{% if message['reasoning_content'] %} [{{ message['reasoning_content'] }}]{% endif %}\\n<turn_end>{% endfor %}",
  "{% if add_generation_prompt %}assistant:{% endif %}",
].join('');

function turn(overrides: Partial<ReplayTurn> = {}): ReplayTurn {
  return {
    model: 'offline-model',
    window: 128,
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world', reasoning_content: 'thought' },
    ],
    tools: [],
    templateVariables: { enable_thinking: true },
    settings: { reasoning_effort: 'medium' },
    generationPrompt: true,
    scenario: 'text',
    ...overrides,
  };
}

test('renders ordered reasoning and stays unavailable without observed generation usage', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);

  const unavailable = await replay.check(turn());

  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.reason, 'generation-count-unavailable');
  assert.equal(unavailable.fullTokenCount, unavailable.incrementalTokenCount);
  assert.equal(unavailable.reusedTokens, 0);
  assert.equal('renderedPrompt' in unavailable, false);
});

test('reports parity after comparing incremental and full IDs with observed usage', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);
  const first = await replay.check(turn());

  assert.equal(first.fullTokenCount !== undefined, true);
  if (first.fullTokenCount === undefined) return;

  const verified = await replay.check(turn({ observedGenerationPromptCount: first.fullTokenCount }));

  assert.equal(verified.status, 'parity');
  assert.equal(verified.fullTokenCount, first.fullTokenCount);
  assert.equal(verified.incrementalTokenCount, first.fullTokenCount);
  assert.equal(verified.observedGenerationPromptCount, first.fullTokenCount);
});

test('reports observed usage mismatches without exposing the rendered prompt', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);
  const first = await replay.check(turn());

  assert.equal(first.fullTokenCount !== undefined, true);
  if (first.fullTokenCount === undefined) return;

  const mismatch = await replay.check(turn({ observedGenerationPromptCount: first.fullTokenCount + 1 }));

  assert.equal(mismatch.status, 'mismatch');
  assert.equal(mismatch.reason, 'observed-count-mismatch');
  assert.equal('messages' in mismatch, false);
});

test('reuses only a stable prefix and invalidates it for rendering inputs', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);
  await replay.check(turn());

  const appended = await replay.check(turn({
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world', reasoning_content: 'thought' },
      { role: 'user', content: 'again' },
    ],
  }));
  assert.ok(appended.reusedTokens > 0);

  const changed = await replay.check(turn({ settings: { reasoning_effort: 'high' } }));
  assert.equal(changed.reusedTokens, 0);
});

test('invalidates the resident prefix when model, window, or tools change', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);
  await replay.check(turn());

  for (const change of [
    { model: 'other-model' },
    { window: 256 },
    { tools: [{ type: 'function', function: { name: 'search' } }], scenario: 'tools' },
  ] satisfies Partial<ReplayTurn>[]) {
    const result = await replay.check(turn(change));
    assert.equal(result.reusedTokens, 0);
  }
});

test('fails closed for images, rendering failures, and malformed turns', async () => {
  const replay = new PromptReplay(TOKENIZER_JSON, TEMPLATE);
  const image = await replay.check(turn({
    observedGenerationPromptCount: 1,
    scenario: 'image',
  }));
  assert.equal(image.status, 'unavailable');
  assert.equal(image.reason, 'image-embeddings-unavailable');

  const imagePart = await replay.check(turn({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  }));
  assert.equal(imagePart.status, 'unavailable');
  assert.equal(imagePart.reason, 'image-embeddings-unavailable');

  const topLevel = await replay.check(turn({ messages: [{ role: 'user', image_url: 'data:image/png,private' }] }));
  assert.equal(topLevel.reason, 'image-embeddings-unavailable');

  const malformedTemplate = new PromptReplay(TOKENIZER_JSON, '{{ unsupported(');
  const renderFailure = await malformedTemplate.check(turn({ observedGenerationPromptCount: 1 }));
  assert.equal(renderFailure.status, 'unavailable');
  assert.equal(renderFailure.reason, 'template-rendering-unavailable');

  const malformed = await replay.check({ model: 'missing' });
  assert.equal(malformed.status, 'invalid');
  assert.equal(malformed.reason, 'invalid-replay-turn');
});
