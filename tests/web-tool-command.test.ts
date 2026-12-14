import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRepoToolRequestedCommand } from '../src/repo-search/engine/repo-tools.ts';
import { buildReplayToolCall } from '../src/llm-protocol/tool-call-parser.ts';

test('the shared command format round-trips an escaped public query', () => {
  const args = { query: 'foo "bar" OSRS' };
  const command = buildRepoToolRequestedCommand('web_search', args);
  const replay = buildReplayToolCall({ id: 'call', command });
  assert.equal(replay.function.name, 'web_search');
  assert.equal(replay.function.arguments, JSON.stringify(args));
});
