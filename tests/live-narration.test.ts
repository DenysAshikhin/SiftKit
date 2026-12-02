import assert from 'node:assert/strict';
import test from 'node:test';

import { completeLiveContent, LiveNarration } from '../src/llm-protocol/live-narration.ts';

test('content is narration until the first native tool-call delta; later content is not', () => {
  const narration = new LiveNarration();

  assert.deepEqual(narration.observeContent('a'), { rawText: 'a', narrationText: 'a' });
  assert.deepEqual(narration.observeContent('ab'), { rawText: 'ab', narrationText: 'ab' });
  assert.deepEqual(narration.observeNativeToolCall(), { rawText: 'ab', narrationText: 'ab' });
  assert.deepEqual(narration.observeContent('ab hidden'), { rawText: 'ab hidden', narrationText: 'ab' });
  // A later tool-call delta keeps the first cut.
  assert.deepEqual(narration.observeNativeToolCall(), { rawText: 'ab hidden', narrationText: 'ab' });
  assert.deepEqual(narration.snapshot(), { rawText: 'ab hidden', narrationText: 'ab' });
});

test('empty content is empty narration', () => {
  assert.deepEqual(new LiveNarration().snapshot(), { rawText: '', narrationText: '' });
  assert.deepEqual(completeLiveContent('', false), { rawText: '', narrationText: '', text: '' });
});

test('tool-call markup in content stays narration without a native tool-call delta', () => {
  const markup = 'Checking first. <tool_call><function=read>';
  assert.deepEqual(completeLiveContent(markup, false), { rawText: markup, narrationText: markup, text: markup });
  assert.deepEqual(completeLiveContent(markup, true), { rawText: markup, narrationText: markup, text: markup });
});
