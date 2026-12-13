import test from 'node:test';
import assert from 'node:assert/strict';

import { IncrementalPromptCounter } from '../bench/prompt-count/counter.ts';

const tokenizer = {
  version: '1.0',
  truncation: null,
  padding: null,
  added_tokens: [
    { id: 4, content: '<tool>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
  ],
  normalizer: null,
  pre_tokenizer: { type: 'Whitespace' },
  post_processor: null,
  decoder: null,
  model: {
    type: 'WordLevel',
    vocab: { '<unk>': 0, '\u{1F600}': 1, alpha: 2, beta: 3, '<tool>': 4 },
    unk_token: '<unk>',
  },
};
const TINY_TOKENIZER_JSON = JSON.stringify(tokenizer);

test('an edit can extend a special token into a longer non-special added token', async () => {
  const longer = JSON.stringify({
    ...tokenizer,
    added_tokens: [
      { id: 4, content: '<tool>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
      { id: 5, content: '<tool>call', single_word: false, lstrip: false, rstrip: false, normalized: false, special: false },
    ],
  });
  const counter = new IncrementalPromptCounter(longer);
  await counter.encode('alpha<tool>', 'model');
  assert.deepEqual(await counter.encode('alpha<tool>call', 'model'), { ids: [2, 5], reusedTokens: 0 });
});

const OVERLAPPING_TOKENIZER_JSON = JSON.stringify({
  ...tokenizer,
  added_tokens: [
    { id: 4, content: '<tool', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
    { id: 5, content: '<tool_call>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
  ],
  model: {
    ...tokenizer.model,
    vocab: { '<unk>': 0, '\u{1F600}': 1, alpha: 2, beta: 3, '<tool': 4, '<tool_call>': 5 },
  },
});

const UNSAFE_TOKENIZER_JSON = JSON.stringify({
  ...tokenizer,
  added_tokens: [
    { id: 4, content: '< tool>', single_word: false, lstrip: false, rstrip: false, normalized: false, special: true },
    { id: 5, content: '<strip>', single_word: false, lstrip: true, rstrip: false, normalized: false, special: true },
    { id: 6, content: '<norm>', single_word: false, lstrip: false, rstrip: false, normalized: true, special: true },
  ],
  model: {
    ...tokenizer.model,
    vocab: { '<unk>': 0, '\u{1F600}': 1, alpha: 2, beta: 3, '< tool>': 4, '<strip>': 5, '<norm>': 6 },
  },
});

test('encodes the whole rendered prompt and reports no reused tokens initially', async () => {
  const counter = new IncrementalPromptCounter(TINY_TOKENIZER_JSON);

  const result = await counter.encode('\u{1F600}<tool> alpha', 'model-a');

  assert.deepEqual(result, { ids: [1, 4, 2], reusedTokens: 0 });
});

test('reuses IDs through an exact special-token boundary after an emoji', async () => {
  const counter = new IncrementalPromptCounter(TINY_TOKENIZER_JSON);
  await counter.encode('\u{1F600}<tool> alpha', 'model-a');

  const result = await counter.encode('\u{1F600}<tool> beta', 'model-a');

  assert.deepEqual(result, { ids: [1, 4, 3], reusedTokens: 2 });
});

test('edits before the last safe boundary force a full encode', async () => {
  const counter = new IncrementalPromptCounter(TINY_TOKENIZER_JSON);
  await counter.encode('\u{1F600}<tool> alpha', 'model-a');

  const result = await counter.encode('\u{1F603}<tool> beta', 'model-a');

  assert.deepEqual(result, { ids: [0, 4, 3], reusedTokens: 0 });
});

test('changing the cache key resets reuse even when the text is unchanged', async () => {
  const counter = new IncrementalPromptCounter(TINY_TOKENIZER_JSON);
  await counter.encode('\u{1F600}<tool> alpha', 'model-a');

  const result = await counter.encode('\u{1F600}<tool> alpha', 'model-b');

  assert.deepEqual(result, { ids: [1, 4, 2], reusedTokens: 0 });
});

test('overlapping marker definitions fall back to a full encode', async () => {
  const counter = new IncrementalPromptCounter(OVERLAPPING_TOKENIZER_JSON);
  await counter.encode('\u{1F600}<tool_call> alpha', 'model-a');

  const result = await counter.encode('\u{1F600}<tool_call> beta', 'model-a');

  assert.deepEqual(result, { ids: [1, 5, 3], reusedTokens: 0 });
});

test('whitespace-stripping and normalization-dependent markers are not boundaries', async () => {
  const counter = new IncrementalPromptCounter(UNSAFE_TOKENIZER_JSON);
  await counter.encode('<norm> alpha', 'model-a');
  assert.equal((await counter.encode('<norm> beta', 'model-a')).reusedTokens, 0);
  await counter.encode('\u{1F600}<strip> alpha', 'model-a');

  const result = await counter.encode('\u{1F600}<strip> beta', 'model-a');

  assert.deepEqual(result, { ids: [1, 5, 3], reusedTokens: 0 });
});
