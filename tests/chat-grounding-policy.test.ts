import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatGroundingPolicy } from '../src/repo-search/chat-grounding-policy.ts';

test('only page evidence delivered in this turn grounds a chat', () => {
  const policy = new ChatGroundingPolicy();
  for (const text of [
    'URL: https://example.org',
    'No readable sources were verified.',
    '{"pages":[]}',
    '{"pages":[{"text":"invented"}]}',
  ]) {
    policy.record(text);
    assert.equal(policy.getStatus(), 'ungrounded');
  }
  policy.record(JSON.stringify({ pages: [{ url: 'https://example.org/', text: 'evidence' }] }));
  assert.equal(policy.getStatus(), 'fetched');
  policy.reset();
  assert.equal(policy.getStatus(), 'ungrounded');
});
