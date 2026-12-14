import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webNarration, webReply, fallback } from '../src/web-search/web-reply.ts';
import { completeLiveContent } from '../src/llm-protocol/live-narration.ts';

test('no chunk prefix exposes a partial tool tag, its body or late markup', () => {
  for (const tag of ['<tool_call>', '<tool_call name="open">', '</tool_call>', '<TOOL_CALL', '<tool_ca', '<too']) {
    const unsafe = 'answer ' + tag + 'private';
    const text = tag === '<tool_ca' || tag === '<too' ? 'answer ' + tag : unsafe;
    for (let n = 0; n <= text.length; n++) {
      const frame = webNarration(text.slice(0, n));
      assert.ok('answer '.startsWith(frame), frame);
    }
    assert.equal(webReply(completeLiveContent(text), [], true).text, fallback);
  }
  for (const text of ['x < 3', 'A <token> ends', '[source](https://example.org)']) {
    assert.equal(webNarration(text), text);
    assert.equal(webReply(completeLiveContent(text), [], true).text, text);
  }
});

test('a forced final with a native call cannot expose accompanying prose or call data', () => {
  const calls = [{ id: 'x', type: 'function' as const, function: { name: 'bad', arguments: '{}' } }];
  const reply = webReply(completeLiveContent('prefix'), calls, true);
  assert.equal(reply.text, fallback);
  assert.deepEqual(reply.toolCalls, []);
  assert.doesNotMatch(JSON.stringify(reply), /prefix|bad/);
});
